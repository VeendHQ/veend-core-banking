/**
 * S8: the command bus (ADR-005; BR-PLT-02, BR-PLT-06, FR-PLT-07, FR-PLT-11; platform-core §12, §13).
 * Acceptance (roadmap P0): N concurrent identical requests run once and get N identical responses.
 */

import { expect } from 'chai';
import fc from 'fast-check';
import { z } from 'zod';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import {
  CommandBus,
  CommandDefinitionError,
  CommandInProgressError,
  CommandNotPermittedError,
  CommandRegistry,
  CommandValidationError,
  IdempotencyKeyInvalidError,
  IdempotencyKeyRequiredError,
  IdempotencyKeyReusedError,
  TransactionLimitExceededError,
  canonicalJson,
  canonicalHash,
  chainHash,
  defineCommand,
  genesisHash,
  sha256Hex,
  summariseError,
  verifyCommandChain
} from '../../../src/platform/commands/index.js';
import { Money } from '../../../src/platform/money/index.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { TxUsageError, withTenantTx } from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { createWidgetTable, principal, widgetRegistry, type Probe } from './fixtures.js';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('platform/commands canonical JSON (unit)', function () {
  it('sorts keys, drops undefined members and writes no whitespace', function () {
    expect(canonicalJson({ b: 1, a: [true, null, 'x'], c: undefined, d: { z: 1, y: 2 } })).to.equal(
      '{"a":[true,null,"x"],"b":1,"d":{"y":2,"z":1}}'
    );
    expect(canonicalJson([undefined])).to.equal('[null]');
    expect(canonicalJson(undefined)).to.equal('null');
  });

  it('honours toJSON, so Money and Dates hash as they serialise', function () {
    expect(canonicalJson({ at: new Date('2026-12-09T10:00:00Z'), amount: Money.of('12.50', 'NGN') })).to.equal(
      '{"amount":12.5,"at":"2026-12-09T10:00:00.000Z"}'
    );
  });

  it('refuses what JSON cannot carry exactly', function () {
    expect(() => canonicalJson({ a: Number.NaN })).to.throw(TypeError, /\$\.a/);
    expect(() => canonicalJson({ a: Infinity })).to.throw(TypeError);
    expect(() => canonicalJson({ a: 1n })).to.throw(TypeError, /bigint/);
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(() => canonicalJson(loop)).to.throw(TypeError, /itself/);
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).to.equal('{"a":{"x":1},"b":{"x":1}}');
  });

  it('gives one text per value whatever the key order, and survives a parse round trip (property)', function () {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        const text = canonicalJson(value);
        expect(canonicalJson(JSON.parse(text))).to.equal(text);
        const reversed = JSON.parse(JSON.stringify(value), function (this: unknown, _k, v: unknown) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            return Object.fromEntries(Object.entries(v as Record<string, unknown>).reverse());
          }
          return v;
        }) as unknown;
        expect(canonicalJson(reversed)).to.equal(text);
      })
    );
  });

  it('chains hashes as BR-PLT-06 defines them', function () {
    const at = new Date('2026-12-09T10:00:00.123Z');
    const payloadHash = canonicalHash({ a: 1 });
    expect(chainHash(genesisHash('alpha'), 7, 'CREATE_WIDGET', payloadHash, 'SUCCEEDED', at)).to.equal(
      sha256Hex([sha256Hex('alpha'), '7', 'CREATE_WIDGET', payloadHash, 'SUCCEEDED', '2026-12-09T10:00:00.123Z'].join('\u001f'))
    );
  });
});

describe('platform/commands definitions (unit)', function () {
  const base = { permission: 'CREATE_CLIENT', idempotency: 'optional' as const, schema: z.object({}), handle: async () => ({ result: {} }) };

  it('checks types, permission codes and idempotency modes', function () {
    expect(() => defineCommand({ ...base, type: 'createWidget' })).to.throw(CommandDefinitionError);
    expect(() => defineCommand({ ...base, type: 'CREATE_WIDGET', permission: 'create' })).to.throw(CommandDefinitionError);
    expect(() => defineCommand({ ...base, type: 'CREATE_WIDGET', idempotency: 'none' as never })).to.throw(CommandDefinitionError);
  });

  it('refuses duplicate and unknown types', function () {
    const registry = new CommandRegistry().register(defineCommand({ ...base, type: 'CREATE_WIDGET' }));
    expect(() => registry.register(defineCommand({ ...base, type: 'CREATE_WIDGET' }))).to.throw(CommandDefinitionError, /already/);
    expect(() => registry.get('NOPE')).to.throw(CommandDefinitionError);
    expect(registry.list().map((d) => d.type)).to.deep.equal(['CREATE_WIDGET']);
  });

  it('records expected errors by code and message, and unknown ones by name only', function () {
    expect(summariseError(new IdempotencyKeyReusedError())).to.include({ code: 'error.msg.idempotency.key.reused' });
    const internal = summariseError(new Error('duplicate key value violates unique constraint "secret_idx" (ssn)=(123)'));
    expect(internal).to.deep.equal({ name: 'Error', code: 'error.msg.platform.server.side.error' });
  });
});

describe('platform/commands bus (S8)', function () {
  const probe: Probe = { runs: 0 };
  const registry = widgetRegistry(probe);
  const bus = new CommandBus(registry);
  const pool = () => getPool();

  async function widgets(name: string): Promise<number> {
    const { rows } = await pool().query<{ n: number }>('SELECT count(*)::int AS n FROM t_alpha.widget WHERE name = $1', [name]);
    return rows[0].n;
  }

  async function lastLog(): Promise<Record<string, unknown>> {
    const { rows } = await pool().query('SELECT * FROM t_alpha.command_log ORDER BY chain_seq DESC LIMIT 1');
    return rows[0] as Record<string, unknown>;
  }

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(pool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await createWidgetTable(pool());
  });

  beforeEach(function () {
    probe.runs = 0;
    probe.gate = undefined;
    probe.entered = undefined;
  });

  after(async function () {
    await dropAppSchemas(pool());
    await closeSequelize();
    await closePools();
  });

  describe('running a command', function () {
    it('runs the handler in one transaction and records the command, its chain link and its entity changes', async function () {
      const out = await bus.execute('CREATE_WIDGET', { name: 'w-one' }, { principal: principal() });
      expect(out.status).to.equal(200);
      expect(out.servedFromCache).to.equal(false);
      expect(out.body).to.deep.equal({ resourceId: out.body && (out.body as { resourceId: number }).resourceId, changes: { name: 'w-one' } });
      expect(out.json).to.equal(JSON.stringify(out.body));
      expect(await widgets('w-one')).to.equal(1);

      const row = await lastLog();
      expect(row).to.include({ type: 'CREATE_WIDGET', permission_code: 'CREATE_CLIENT', status: 'SUCCEEDED', actor_type: 'SERVICE', actor_id: 'svc' });
      expect(Number(row.id)).to.equal(out.commandId);
      expect(row.entity).to.equal('widget');
      expect(row.payload_canonical).to.deep.equal({ name: 'w-one' });
      expect(row.payload_hash).to.equal(canonicalHash({ name: 'w-one' }));
      expect(row.prev_hash).to.equal(genesisHash('alpha'));
      expect(row.hash).to.equal(
        chainHash(row.prev_hash as string, out.commandId!, 'CREATE_WIDGET', row.payload_hash as string, 'SUCCEEDED', row.finished_at as Date)
      );
      const { rows: audit } = await pool().query('SELECT * FROM t_alpha.entity_audit WHERE command_id = $1', [out.commandId]);
      expect(audit).to.have.length(1);
      expect(audit[0]).to.include({ entity: 'widget', before: null });
      expect(audit[0].after).to.deep.equal({ name: 'w-one' });
    });

    it('refuses to run inside an open transaction (one command, one transaction)', async function () {
      const err = await rejection(withTenantTx('alpha', () => bus.execute('CREATE_WIDGET', { name: 'nested' }, { principal: principal() })));
      expect(err).to.be.instanceOf(TxUsageError);
    });

    it('refuses platform principals, which hold no tenant data', async function () {
      const err = await rejection(bus.execute('CREATE_WIDGET', { name: 'p' }, { principal: principal({ tenantKey: null, actorType: 'PLATFORM', permissions: ['PLATFORM_ADMIN'] }) }));
      expect(err).to.be.instanceOf(CommandNotPermittedError);
    });
  });

  describe('refusals and failures are recorded too (FR-PLT-07)', function () {
    it('rejects a principal without the permission, and logs REJECTED', async function () {
      const err = await rejection(bus.execute('CREATE_WIDGET', { name: 'no-perm' }, { principal: principal({ permissions: ['READ_CLIENT'] }) }));
      expect(err).to.be.instanceOf(CommandNotPermittedError);
      expect(err.message).to.equal('User has no authority to: CREATE_CLIENT');
      expect(probe.runs).to.equal(0);
      const row = await lastLog();
      expect(row).to.include({ status: 'REJECTED', type: 'CREATE_WIDGET' });
      expect(row.error).to.deep.include({ code: 'error.msg.not.authorized' });
    });

    it('fails invalid input before running, and logs FAILED with the input as sent', async function () {
      const err = await rejection(bus.execute('CREATE_WIDGET', { name: '', extra: 1 }, { principal: principal() }));
      expect(err).to.be.instanceOf(CommandValidationError);
      expect((err as CommandValidationError).resource).to.equal('widget');
      expect(probe.runs).to.equal(0);
      const row = await lastLog();
      expect(row).to.include({ status: 'FAILED' });
      expect(row.payload_canonical).to.deep.equal({ name: '', extra: 1 });
    });

    it('rolls back a failing handler entirely, logs FAILED in its own transaction, and stores no response', async function () {
      const err = await rejection(bus.execute('CREATE_WIDGET', { name: 'w-fail', fail: true }, { principal: principal(), idempotencyKey: 'k-fail' }));
      expect(err.message).to.equal('refused');
      expect(await widgets('w-fail')).to.equal(0);
      const row = await lastLog();
      expect(row).to.include({ status: 'FAILED', idempotency_key: 'k-fail' });
      expect(row.error).to.deep.equal({ name: 'FineractApiError', status: 403, code: 'error.msg.widget.refused', message: 'Widget refused.' });
      const { rows: audit } = await pool().query('SELECT 1 FROM t_alpha.entity_audit WHERE command_id = $1', [row.id]);
      expect(audit, 'entity changes roll back with the command').to.have.length(0);
      const { rows: keys } = await pool().query("SELECT 1 FROM t_alpha.idempotency_key WHERE key = 'k-fail'");
      expect(keys).to.have.length(0);

      // Nothing was stored, so the same request may be retried and runs again.
      const again = await rejection(bus.execute('CREATE_WIDGET', { name: 'w-fail', fail: true }, { principal: principal(), idempotencyKey: 'k-fail' }));
      expect(again.message).to.equal('refused');
      expect(probe.runs).to.equal(2);
    });
  });

  describe('idempotency (BR-PLT-02)', function () {
    it('replays the stored response byte for byte, without running again', async function () {
      const first = await bus.execute('CREATE_WIDGET', { name: 'w-replay' }, { principal: principal(), idempotencyKey: 'k-replay' });
      const second = await bus.execute('CREATE_WIDGET', { name: 'w-replay' }, { principal: principal(), idempotencyKey: 'k-replay' });
      expect(probe.runs).to.equal(1);
      expect(second.servedFromCache).to.equal(true);
      expect(second.json).to.equal(first.json);
      expect(second.status).to.equal(200);
      expect(second.commandId).to.equal(first.commandId);
      expect(await widgets('w-replay')).to.equal(1);
    });

    it('refuses the same key with a different request (409), and keys belong to one client', async function () {
      await bus.execute('CREATE_WIDGET', { name: 'w-key' }, { principal: principal(), idempotencyKey: 'k-reuse' });
      const before = (await lastLog()).id;
      const err = await rejection(bus.execute('CREATE_WIDGET', { name: 'w-other' }, { principal: principal(), idempotencyKey: 'k-reuse' }));
      expect(err).to.be.instanceOf(IdempotencyKeyReusedError);
      expect((await lastLog()).id, 'a key-reuse answer adds no command_log row').to.equal(before);

      const other = await bus.execute('CREATE_WIDGET', { name: 'w-other' }, { principal: principal({ actorId: 'svc2' }), idempotencyKey: 'k-reuse' });
      expect(other.servedFromCache).to.equal(false);
    });

    it('refuses malformed keys', async function () {
      for (const key of ['', 'has space', 'x'.repeat(201), 'derived:abc', 'naïve']) {
        const err = await rejection(bus.execute('CREATE_WIDGET', { name: 'w-bad-key' }, { principal: principal(), idempotencyKey: key }));
        expect(err, key).to.be.instanceOf(IdempotencyKeyInvalidError);
      }
    });

    it('requires a key from OAuth2 callers on money-moving commands', async function () {
      const err = await rejection(bus.execute('PAY_WIDGET', { widget: 'p-req', amount: 10 }, { principal: principal() }));
      expect(err).to.be.instanceOf(IdempotencyKeyRequiredError);
      expect(probe.runs).to.equal(0);
    });

    it('derives a key for Fineract-compat Basic callers, valid for 24 hours (D6 §4)', async function () {
      const basic = principal({ actorId: 'veend', via: 'BASIC' });
      const first = await bus.execute('PAY_WIDGET', { widget: 'p-derived', amount: 25, note: 'first' }, { principal: basic });
      const dup = await bus.execute('PAY_WIDGET', { widget: 'p-derived', amount: 25, note: 'retry' }, { principal: basic });
      expect(dup.servedFromCache).to.equal(true);
      expect(dup.json).to.equal(first.json);
      const other = await bus.execute('PAY_WIDGET', { widget: 'p-derived', amount: 26 }, { principal: basic });
      expect(other.servedFromCache).to.equal(false);
      expect(probe.runs).to.equal(2);

      await pool().query("UPDATE t_alpha.idempotency_key SET created_at = now() - interval '25 hours' WHERE client_id = 'veend' AND derived");
      const later = await bus.execute('PAY_WIDGET', { widget: 'p-derived', amount: 25 }, { principal: basic });
      expect(later.servedFromCache).to.equal(false);
      expect(probe.runs).to.equal(3);
    });

    it('100 concurrent identical requests run once and get 100 identical responses (acceptance)', async function () {
      this.timeout(60_000);
      probe.gate = new Promise((r) => setTimeout(r, 50));
      const outcomes = await Promise.all(
        Array.from({ length: 100 }, () => bus.execute('CREATE_WIDGET', { name: 'w-100' }, { principal: principal(), idempotencyKey: 'k-100' }))
      );
      expect(probe.runs).to.equal(1);
      expect(await widgets('w-100')).to.equal(1);
      expect(new Set(outcomes.map((o) => o.json)).size).to.equal(1);
      expect(outcomes.filter((o) => o.servedFromCache)).to.have.length(99);
    });

    it('across processes the advisory lock does the same: one run, identical responses', async function () {
      this.timeout(60_000);
      probe.gate = new Promise((r) => setTimeout(r, 200));
      const buses = Array.from({ length: 12 }, () => new CommandBus(registry));
      const outcomes = await Promise.all(
        buses.map((b) => b.execute('CREATE_WIDGET', { name: 'w-procs' }, { principal: principal(), idempotencyKey: 'k-procs' }))
      );
      expect(probe.runs).to.equal(1);
      expect(await widgets('w-procs')).to.equal(1);
      expect(new Set(outcomes.map((o) => o.json)).size).to.equal(1);
      expect(outcomes.filter((o) => o.servedFromCache)).to.have.length(11);
    });

    it('answers 425 when the first request is still running after the wait, in-process and across processes', async function () {
      const gate = deferred();
      const entered = deferred();
      probe.gate = gate.promise;
      probe.entered = entered.resolve;
      const quick = new CommandBus(registry, { inFlightWaitMs: 150 });
      const other = new CommandBus(registry, { inFlightWaitMs: 150 });
      const first = quick.execute('CREATE_WIDGET', { name: 'w-425' }, { principal: principal(), idempotencyKey: 'k-425' });
      await entered.promise;
      expect(await rejection(quick.execute('CREATE_WIDGET', { name: 'w-425' }, { principal: principal(), idempotencyKey: 'k-425' }))).to.be.instanceOf(
        CommandInProgressError
      );
      expect(await rejection(other.execute('CREATE_WIDGET', { name: 'w-425' }, { principal: principal(), idempotencyKey: 'k-425' }))).to.be.instanceOf(
        CommandInProgressError
      );
      expect(await rejection(quick.execute('CREATE_WIDGET', { name: 'w-diff' }, { principal: principal(), idempotencyKey: 'k-425' }))).to.be.instanceOf(
        IdempotencyKeyReusedError
      );
      gate.resolve();
      const done = await first;
      const after = await other.execute('CREATE_WIDGET', { name: 'w-425' }, { principal: principal(), idempotencyKey: 'k-425' });
      expect(after.servedFromCache).to.equal(true);
      expect(after.json).to.equal(done.json);
      expect(probe.runs).to.equal(1);
    });
  });

  describe('transaction limits (FR-PLT-11)', function () {
    let teller: number;
    let supervisor: number;
    let unlimited: number;

    before(async function () {
      const role = async (name: string) =>
        Number((await pool().query<{ id: string }>('INSERT INTO t_alpha.role (name) VALUES ($1) RETURNING id', [name])).rows[0].id);
      teller = await role('TELLER');
      supervisor = await role('SUPERVISOR');
      unlimited = await role('NO_LIMITS');
      await pool().query(
        `INSERT INTO t_alpha.transaction_limit (role_id, permission_code, currency, per_txn_max, per_day_max)
         VALUES ($1, 'REPAYMENT_LOAN', 'NGN', 1000, 2500), ($2, 'REPAYMENT_LOAN', 'NGN', 5000, NULL)`,
        [teller, supervisor]
      );
    });

    const roles = (...ids: number[]) => ids.map((id) => ({ id, name: String(id), description: null }));
    const pay = (actorId: string, roleIds: number[], amount: number, key: string, currency = 'NGN') =>
      bus.execute('PAY_WIDGET', { widget: `lim-${actorId}`, amount, currency }, { principal: principal({ actorId, roles: roles(...roleIds) }), idempotencyKey: key });

    it('refuses an amount over the per-transaction limit, and logs REJECTED with the amount', async function () {
      const err = await rejection(pay('t1', [teller], 1500, 'l-1'));
      expect(err).to.be.instanceOf(TransactionLimitExceededError);
      expect((err as TransactionLimitExceededError).kind).to.equal('PER_TRANSACTION');
      expect(err.message).to.equal('The amount exceeds the per-transaction limit of 1000 NGN for REPAYMENT_LOAN.');
      expect(probe.runs).to.equal(0);
      const row = await lastLog();
      expect(row).to.include({ status: 'REJECTED', amount: '1500.000000', currency: 'NGN' });
    });

    it("refuses an amount that would take the actor's day over the daily limit", async function () {
      await pay('t2', [teller], 1000, 'l-2');
      await pay('t2', [teller], 1000, 'l-3');
      const err = await rejection(pay('t2', [teller], 600, 'l-4'));
      expect((err as TransactionLimitExceededError).kind).to.equal('PER_DAY');
      await pay('t2', [teller], 500, 'l-5');
      expect(probe.runs).to.equal(3);
    });

    it('applies limits per currency, takes the most generous role, and leaves roles without limits unlimited', async function () {
      await pay('t3', [teller], 9999, 'l-6', 'USD');
      await pay('t4', [teller, supervisor], 4000, 'l-7');
      await pay('t4', [teller, supervisor], 4000, 'l-8');
      await pay('t5', [unlimited], 1_000_000, 'l-9');
      await pay('t6', [], 1_000_000, 'l-10');
      expect(probe.runs).to.equal(5);
    });

    it('lets only one of two concurrent commands use the last of the daily allowance', async function () {
      await pay('t7', [teller], 1000, 'l-11');
      await pay('t7', [teller], 1000, 'l-12');
      const results = await Promise.allSettled([pay('t7', [teller], 400, 'l-13'), pay('t7', [teller], 400, 'l-14')]);
      expect(results.filter((r) => r.status === 'fulfilled')).to.have.length(1);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(failed.reason).to.be.instanceOf(TransactionLimitExceededError);
    });
  });

  describe('the audit chain (BR-PLT-06)', function () {
    it('verifies from genesis to head', async function () {
      const result = await verifyCommandChain('alpha', 7);
      const { rows } = await pool().query<{ n: number }>('SELECT count(*)::int AS n FROM t_alpha.command_log WHERE hash IS NOT NULL');
      expect(result).to.deep.equal({ ok: true, checked: rows[0].n });
      expect(rows[0].n).to.be.greaterThan(20);
    });

    it('cannot be changed or deleted under the tenant role', async function () {
      for (const sql of ["UPDATE command_log SET status = 'FAILED'", 'DELETE FROM command_log', 'DELETE FROM entity_audit', 'DELETE FROM command_chain']) {
        const err = await rejection(withTenantTx('alpha', (tx) => tx.execute(sql)));
        expect(err.message, sql).to.match(/permission denied/);
      }
    });

    it('detects a changed status, payload or removed row', async function () {
      const { rows } = await pool().query<{ id: string; chain_seq: string }>(
        "SELECT id, chain_seq FROM t_alpha.command_log WHERE status = 'SUCCEEDED' ORDER BY chain_seq LIMIT 1 OFFSET 2"
      );
      const { id, chain_seq } = rows[0];

      await pool().query("UPDATE t_alpha.command_log SET status = 'FAILED' WHERE id = $1", [id]);
      expect((await verifyCommandChain('alpha')).broken).to.deep.equal({ chainSeq: Number(chain_seq), id: Number(id), reason: 'hash' });
      await pool().query("UPDATE t_alpha.command_log SET status = 'SUCCEEDED' WHERE id = $1", [id]);

      await pool().query(`UPDATE t_alpha.command_log SET payload_canonical = payload_canonical || '{"x":1}' WHERE id = $1`, [id]);
      expect((await verifyCommandChain('alpha')).broken?.reason).to.equal('payload_hash');
      await pool().query(`UPDATE t_alpha.command_log SET payload_canonical = payload_canonical - 'x' WHERE id = $1`, [id]);
      expect((await verifyCommandChain('alpha')).ok).to.equal(true);

      await pool().query('DELETE FROM t_alpha.entity_audit WHERE command_id = $1', [id]);
      await pool().query('UPDATE t_alpha.idempotency_key SET command_id = NULL WHERE command_id = $1', [id]);
      await pool().query('UPDATE t_alpha.outbox_event SET command_id = NULL WHERE command_id = $1', [id]);
      await pool().query('DELETE FROM t_alpha.command_log WHERE id = $1', [id]);
      expect((await verifyCommandChain('alpha')).broken?.reason).to.equal('sequence');
    });
  });
});
