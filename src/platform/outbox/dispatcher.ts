/**
 * The outbox dispatcher (ADR-006; processing §4).
 *
 * For each serving tenant (ACTIVE or SUSPENDED: a suspended tenant's committed events still go out) it
 * claims pending events in id order with `FOR UPDATE SKIP LOCKED`, hands the batch to its sink and sets
 * `dispatched_at`, all in one transaction. So:
 * - several dispatchers can run at once and never hand the same event to the sink concurrently;
 * - if the sink fails, the transaction rolls back and the events are retried on the next pass;
 * - if the process dies after the sink accepted a batch but before the commit, the batch goes to the
 *   sink again: delivery is at least once, and consumers deduplicate on the event id (BR-EVT-02).
 *
 * It wakes on NOTIFY (sent when a command commits) and also polls every `pollIntervalMs` (1 s), which
 * covers missed notifications, a lost LISTEN connection and events written while it was down.
 * Ordering across dispatchers is not guaranteed; per-aggregate ordering is the sink's job (BR-EVT-04, P5).
 */

import pg from 'pg';
import config from '../../config/index.js';
import log from '../../services/logger/index.js';
import { listTenants } from '../tenancy/registry.js';
import { withTenantTx } from '../tx/index.js';
import { OUTBOX_CHANNEL, type OutboxEnvelope } from './events.js';

export interface OutboxRecord {
  /** The outbox row id: increasing within a tenant. */
  outboxId: number;
  envelope: OutboxEnvelope;
}

/** Where dispatched events go. `publish` must be idempotent per event id: it may see an event again. */
export interface OutboxSink {
  readonly name: string;
  publish(records: readonly OutboxRecord[]): Promise<void>;
}

export interface OutboxDispatcherOptions {
  sink: OutboxSink;
  batchSize?: number;
  pollIntervalMs?: number;
  /** Tenants to serve; defaults to every ACTIVE or SUSPENDED tenant in the registry. */
  tenants?: () => Promise<string[]>;
  /** Connection for LISTEN; defaults to DATABASE_URL. */
  listenUrl?: string;
}

interface Row {
  id: string;
  event_uid: string;
  type: string;
  version: number;
  aggregate_type: string | null;
  aggregate_id: string | null;
  aggregate_external_id: string | null;
  payload: unknown;
  command_id: string | null;
  created_at: Date;
  business_date: string | null;
}

function toRecord(tenant: string, row: Row): OutboxRecord {
  const envelope: OutboxEnvelope = {
    id: row.event_uid,
    type: row.type,
    version: row.version,
    tenant,
    occurredAt: row.created_at.toISOString(),
    ...(row.business_date ? { businessDate: row.business_date } : {}),
    ...(row.command_id ? { commandId: Number(row.command_id) } : {}),
    ...(row.aggregate_type
      ? {
          aggregate: {
            type: row.aggregate_type,
            ...(row.aggregate_id !== null ? { id: Number(row.aggregate_id) } : {}),
            ...(row.aggregate_external_id !== null ? { externalId: row.aggregate_external_id } : {})
          }
        }
      : {}),
    data: row.payload
  };
  return { outboxId: Number(row.id), envelope };
}

async function servingTenants(): Promise<string[]> {
  return (await listTenants()).filter((t) => t.status === 'ACTIVE' || t.status === 'SUSPENDED').map((t) => t.key);
}

export class OutboxDispatcher {
  private readonly sink: OutboxSink;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly tenants: () => Promise<string[]>;
  private readonly listenUrl: string;
  /** Per tenant: the pass in progress, and whether another was asked for meanwhile. */
  private readonly running = new Map<string, { pass: Promise<number>; again: boolean }>();
  private timer?: NodeJS.Timeout;
  private polling?: Promise<unknown>;
  private listener?: pg.Client;
  private stopped = true;

  constructor(options: OutboxDispatcherOptions) {
    this.sink = options.sink;
    this.batchSize = options.batchSize ?? 500;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.tenants = options.tenants ?? servingTenants;
    this.listenUrl = options.listenUrl ?? config.database.url;
  }

  /** Dispatch everything pending for one tenant now. Returns how many events went to the sink. */
  async dispatchTenant(tenantKey: string): Promise<number> {
    let total = 0;
    for (;;) {
      const n = await withTenantTx({ tenant: tenantKey, statementTimeoutMs: 30_000 }, async (tx) => {
        const rows = await tx.query<Row>(
          `SELECT id, event_uid, type, version, aggregate_type, aggregate_id, aggregate_external_id, payload, command_id, created_at,
                  business_date
             FROM outbox_event
            WHERE dispatched_at IS NULL
            ORDER BY id
            LIMIT $1
              FOR UPDATE SKIP LOCKED`,
          [this.batchSize]
        );
        if (rows.length === 0) return 0;
        await this.sink.publish(rows.map((row) => toRecord(tenantKey, row)));
        await tx.execute('UPDATE outbox_event SET dispatched_at = now() WHERE id = ANY($1::bigint[])', [rows.map((r) => r.id)]);
        return rows.length;
      });
      total += n;
      if (n < this.batchSize) return total;
    }
  }

  /** One pass over every tenant. A failing tenant is logged and does not stop the others. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (const tenant of await this.tenants()) {
      try {
        total += await this.schedule(tenant);
      } catch (err) {
        log.error('Outbox dispatch failed; will retry', { tenant, sink: this.sink.name, err });
      }
    }
    return total;
  }

  /** Run a pass for the tenant, or, if one is running, make sure another follows it. */
  private schedule(tenant: string): Promise<number> {
    const current = this.running.get(tenant);
    if (current) {
      current.again = true;
      return current.pass;
    }
    const entry = { pass: Promise.resolve(0), again: false };
    entry.pass = (async () => {
      let total = 0;
      try {
        do {
          entry.again = false;
          total += await this.dispatchTenant(tenant);
        } while (entry.again && !this.stopped);
        return total;
      } finally {
        this.running.delete(tenant);
      }
    })();
    this.running.set(tenant, entry);
    return entry.pass;
  }

  /** Start polling and listening. */
  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.listen();
    const tick = () => {
      if (this.stopped) return;
      this.polling = this.runOnce().finally(() => {
        if (!this.stopped) this.timer = setTimeout(tick, this.pollIntervalMs);
      });
    };
    tick();
  }

  private async listen(): Promise<void> {
    if (this.stopped) return;
    const client = new pg.Client({ connectionString: this.listenUrl, application_name: 'fineract-mod:outbox-listen' });
    const retry = () => {
      if (this.listener !== client) return;
      this.listener = undefined;
      client.end().catch(() => undefined);
      if (!this.stopped) setTimeout(() => void this.listen(), this.pollIntervalMs * 5).unref();
    };
    client.on('error', (err) => {
      log.warn('Outbox LISTEN connection lost; polling continues', { err });
      retry();
    });
    client.on('end', retry);
    client.on('notification', (msg) => {
      if (msg.channel !== OUTBOX_CHANNEL || !msg.payload || this.stopped) return;
      this.schedule(msg.payload).catch((err: unknown) => log.error('Outbox dispatch failed; will retry', { tenant: msg.payload, err }));
    });
    this.listener = client;
    try {
      await client.connect();
      await client.query(`LISTEN ${OUTBOX_CHANNEL}`);
    } catch (err) {
      log.warn('Outbox LISTEN unavailable; polling only', { err });
      retry();
    }
  }

  /** Stop and wait for passes in progress. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const listener = this.listener;
    this.listener = undefined;
    await listener?.end().catch(() => undefined);
    await this.polling;
    await Promise.allSettled([...this.running.values()].map((r) => r.pass));
  }
}
