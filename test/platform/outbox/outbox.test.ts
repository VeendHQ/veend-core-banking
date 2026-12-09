/**
 * S9: the transactional outbox and its dispatcher (ADR-006; FR-EVT-01, BR-EVT-01, BR-EVT-02).
 * Acceptance (roadmap P0): an event survives a crash after commit.
 */

import { expect } from 'chai';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { CommandBus, CommandRegistry, defineCommand } from '../../../src/platform/commands/index.js';
import {
  OutboxDispatcher,
  OutboxEventError,
  QueueSink,
  addOutboxEvents,
  newEventUid,
  type OutboxRecord,
  type OutboxSink
} from '../../../src/platform/outbox/index.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { setTenantStatus, tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../src/platform/tx/index.js';
import { z } from 'zod';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { createWidgetTable, principal, widgetRegistry, type Probe } from '../commands/fixtures.js';

const CHILD = fileURLToPath(new URL('./crash-child.ts', import.meta.url));

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

/** A sink that remembers what it was given, and can be told to fail. */
class MemorySink implements OutboxSink {
  readonly name = 'memory';
  readonly records: OutboxRecord[] = [];
  failNext = false;
  onPublish?: () => void;
  async publish(records: readonly OutboxRecord[]): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('sink unavailable');
    }
    this.records.push(...records);
    this.onPublish?.();
  }
  ids(): string[] {
    return this.records.map((r) => r.envelope.id);
  }
}

describe('platform/outbox event ids and the queue sink (unit)', function () {
  it('makes sortable, unique ULID event ids', function () {
    const a = newEventUid(1_700_000_000_000);
    const b = newEventUid(1_700_000_000_001);
    expect(a).to.match(/^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a < b).to.equal(true);
    expect(new Set(Array.from({ length: 1000 }, () => newEventUid())).size).to.equal(1000);
  });

  it('queues one job per event, keyed by the event id so a redelivered event is not queued twice', async function () {
    const added: Array<{ data: unknown; jobId: string }> = [];
    const sink = new QueueSink({ add: async (data, options) => added.push({ data, jobId: options.jobId }) });
    const envelope = { id: 'evt_X', type: 'loan.disbursed', version: 1, tenant: 'alpha', occurredAt: '2026-12-09T00:00:00.000Z', data: {} };
    await sink.publish([{ outboxId: 1, envelope }]);
    expect(added).to.deep.equal([{ data: envelope, jobId: 'evt_X' }]);
  });
});

describe('platform/outbox (S9)', function () {
  const probe: Probe = { runs: 0 };
  const bus = new CommandBus(widgetRegistry(probe));
  const pool = () => getPool();
  const create = (name: string, extra: object = {}) => bus.execute('CREATE_WIDGET', { name, ...extra }, { principal: principal() });

  async function pending(schema = 't_alpha'): Promise<number> {
    const { rows } = await pool().query<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.outbox_event WHERE dispatched_at IS NULL`);
    return rows[0].n;
  }

  async function drain(): Promise<void> {
    await new OutboxDispatcher({ sink: new MemorySink(), tenants: async () => ['alpha', 'beta'] }).runOnce();
  }

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(pool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await provisionTenant({ key: 'beta', name: 'Beta' });
    await createWidgetTable(pool());
    await createWidgetTable(pool(), 't_beta');
  });

  beforeEach(async function () {
    await drain();
  });

  after(async function () {
    await dropAppSchemas(pool());
    await closeSequelize();
    await closePools();
  });

  describe('writing events', function () {
    it('writes emitted events in the command transaction, with the command id', async function () {
      const out = await create('o-one');
      const { rows } = await pool().query('SELECT * FROM t_alpha.outbox_event WHERE command_id = $1', [out.commandId]);
      expect(rows).to.have.length(1);
      expect(rows[0]).to.include({ type: 'widget.created', version: 1, aggregate_type: 'widget', dispatched_at: null });
      expect(rows[0].payload).to.deep.equal({ name: 'o-one', widgetId: (out.body as { resourceId: number }).resourceId });
      expect(rows[0].event_uid).to.match(/^evt_/);
    });

    it('writes nothing when the command fails (BR-EVT-01)', async function () {
      const before = await pending();
      await rejection(create('o-fail', { fail: true }));
      expect(await pending()).to.equal(before);
    });

    it('fails the command for an invalid event', async function () {
      const registry = new CommandRegistry().register(
        defineCommand({
          type: 'EMIT_BAD',
          permission: 'CREATE_CLIENT',
          idempotency: 'optional',
          schema: z.object({}),
          async handle({ emit }) {
            emit({ type: 'Widget Created', data: {} });
            return { result: {} };
          }
        })
      );
      const err = await rejection(new CommandBus(registry).execute('EMIT_BAD', {}, { principal: principal() }));
      expect(err).to.be.instanceOf(OutboxEventError);
    });

    it('lets jobs add events in their own tenant transaction, but never in a platform one', async function () {
      const [uid] = await withTenantTx('alpha', (tx) => addOutboxEvents(tx, [{ type: 'cob.completed', data: { cobDate: '2026-12-08' } }]));
      const { rows } = await pool().query('SELECT command_id, aggregate_type FROM t_alpha.outbox_event WHERE event_uid = $1', [uid]);
      expect(rows[0]).to.deep.equal({ command_id: null, aggregate_type: null });
      const { withPlatformTx } = await import('../../../src/platform/tx/index.js');
      expect(await rejection(withPlatformTx((tx) => addOutboxEvents(tx, [{ type: 'cob.completed', data: {} }])))).to.be.instanceOf(OutboxEventError);
    });

    it('lets the application set dispatched_at but never change or delete an event', async function () {
      await create('o-locked');
      for (const sql of ["UPDATE outbox_event SET type = 'x.y'", 'UPDATE outbox_event SET payload = payload', 'DELETE FROM outbox_event']) {
        const err = await rejection(withTenantTx('alpha', (tx) => tx.execute(sql)));
        expect(err.message, sql).to.match(/permission denied/);
      }
    });
  });

  describe('dispatching', function () {
    it('hands pending events to the sink in id order as Fineract-Mod envelopes, once', async function () {
      const a = await create('o-a');
      const b = await create('o-b');
      const sink = new MemorySink();
      const dispatcher = new OutboxDispatcher({ sink, tenants: async () => ['alpha'] });
      expect(await dispatcher.runOnce()).to.equal(2);
      const [first, second] = sink.records;
      expect(first.outboxId).to.be.lessThan(second.outboxId);
      expect(first.envelope).to.deep.include({ type: 'widget.created', version: 1, tenant: 'alpha', commandId: a.commandId });
      expect(first.envelope.aggregate).to.deep.equal({ type: 'widget', id: (a.body as { resourceId: number }).resourceId });
      expect(first.envelope.occurredAt).to.match(/^\d{4}-\d{2}-\d{2}T.*Z$/);
      expect(second.envelope.commandId).to.equal(b.commandId);
      expect(await pending()).to.equal(0);
      expect(await dispatcher.runOnce()).to.equal(0);
    });

    it('keeps events pending when the sink fails, and delivers them on the next pass', async function () {
      await create('o-retry');
      const sink = new MemorySink();
      sink.failNext = true;
      const dispatcher = new OutboxDispatcher({ sink, tenants: async () => ['alpha'] });
      expect(await dispatcher.runOnce()).to.equal(0);
      expect(await pending()).to.equal(1);
      expect(await dispatcher.runOnce()).to.equal(1);
      expect(await pending()).to.equal(0);
    });

    it('dispatches in batches, and concurrent dispatchers never hand over the same event', async function () {
      this.timeout(60_000);
      await withTenantTx('alpha', (tx) =>
        addOutboxEvents(tx, Array.from({ length: 1200 }, (_, i) => ({ type: 'widget.bulk', aggregate: { type: 'widget', id: i }, data: { i } })))
      );
      const sinks = [new MemorySink(), new MemorySink(), new MemorySink()];
      const total = (
        await Promise.all(sinks.map((sink) => new OutboxDispatcher({ sink, batchSize: 100, tenants: async () => ['alpha'] }).runOnce()))
      ).reduce((x, y) => x + y, 0);
      const ids = sinks.flatMap((s) => s.ids());
      expect(total).to.equal(1200);
      expect(new Set(ids).size).to.equal(1200);
      for (const sink of sinks) {
        const order = sink.records.map((r) => r.outboxId);
        expect(order, 'each dispatcher sees its batches in id order').to.deep.equal([...order].sort((x, y) => x - y));
      }
    });

    it('keeps tenants apart, and still dispatches a suspended tenant', async function () {
      await create('o-alpha');
      await new CommandBus(widgetRegistry(probe)).execute('CREATE_WIDGET', { name: 'o-beta' }, { principal: principal({ tenantKey: 'beta' }) });
      await setTenantStatus('beta', 'SUSPENDED');
      try {
        const sink = new MemorySink();
        await new OutboxDispatcher({ sink }).runOnce();
        const byTenant = Object.fromEntries(sink.records.map((r) => [r.envelope.tenant, (r.envelope.data as { name: string }).name]));
        expect(byTenant).to.deep.equal({ alpha: 'o-alpha', beta: 'o-beta' });
      } finally {
        await setTenantStatus('beta', 'ACTIVE');
      }
    });

    it('wakes on the commit notification, without waiting for the poll', async function () {
      const sink = new MemorySink();
      const dispatcher = new OutboxDispatcher({ sink, pollIntervalMs: 60_000, tenants: async () => ['alpha'] });
      await dispatcher.start();
      try {
        await new Promise((r) => setTimeout(r, 100)); // the first poll finds nothing
        const delivered = new Promise<void>((resolve) => (sink.onPublish = resolve));
        const started = Date.now();
        await create('o-notify');
        await delivered;
        expect(Date.now() - started).to.be.lessThan(2_000);
        expect(sink.records.map((r) => (r.envelope.data as { name: string }).name)).to.deep.equal(['o-notify']);
      } finally {
        await dispatcher.stop();
      }
    });
  });

  describe('crashes (acceptance)', function () {
    this.timeout(60_000);

    function child(...args: string[]) {
      const result = spawnSync(process.execPath, ['--import', 'tsx', CHILD, ...args], { env: process.env, encoding: 'utf8' });
      expect(result.signal, result.stderr).to.equal('SIGKILL');
    }

    it('an event committed by a process that dies at once is still dispatched', async function () {
      child('command', 'o-crash');
      const { rows } = await pool().query("SELECT count(*)::int AS n FROM t_alpha.widget WHERE name = 'o-crash'");
      expect(rows[0].n, 'the command committed').to.equal(1);
      const sink = new MemorySink();
      await new OutboxDispatcher({ sink, tenants: async () => ['alpha'] }).runOnce();
      expect(sink.records.map((r) => (r.envelope.data as { name: string }).name)).to.deep.equal(['o-crash']);
    });

    it('a dispatcher that dies after handing events over leaves them pending, so they go out again (at least once)', async function () {
      await create('o-twice');
      const file = join(mkdtempSync(join(tmpdir(), 'outbox-')), 'ids.json');
      child('dispatch', file);
      const handedOver = JSON.parse(readFileSync(file, 'utf8')) as string[];
      expect(handedOver).to.have.length(1);
      expect(await pending()).to.equal(1);
      const sink = new MemorySink();
      await new OutboxDispatcher({ sink, tenants: async () => ['alpha'] }).runOnce();
      expect(sink.ids()).to.deep.equal(handedOver);
    });
  });
});
