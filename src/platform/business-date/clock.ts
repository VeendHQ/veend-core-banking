/**
 * The business-date clock (FR-PLT-08, processing §5): rolls each tenant's business date to today in
 * the tenant's timezone, shortly after local midnight.
 *
 * - **One leader.** Any number of clock processes may run; the one holding a session advisory lock on a
 *   dedicated connection is the leader and the only one that rolls. If that connection drops, the lock
 *   goes with it and another process takes over on its next attempt.
 * - **Through the command bus.** A roll is an UPDATE_BUSINESS_DATE command by a system principal, so it
 *   is permission-checked, audited in `command_log`, emits `business_date.changed`, and carries the
 *   idempotency key `clock-<date>`: a second roll to the same date (a leadership hand-over mid-roll) is
 *   a replay, never a second change.
 * - **Forward only.** It rolls only when today is after the current business date; a date that operations
 *   moved ahead manually stays until the calendar catches up. After an outage it jumps straight to today
 *   and the event lists the skipped COB dates (BR-PLT-05).
 * - **Held commands expire.** On the same tick the leader expires maker-checker requests past their TTL
 *   (BR-PLT-04, src/platform/maker-checker/store.ts).
 */

import pg from 'pg';
import config from '../../config/index.js';
import log from '../../services/logger/index.js';
import { CommandBus, commandBus } from '../commands/bus.js';
import type { Principal } from '../iam/principal.js';
import { listTenants, type TenantRecord } from '../tenancy/registry.js';
import { withTenantTx } from '../tx/index.js';
import { expireRequests } from '../maker-checker/store.js';
import { todayIn } from './dates.js';
import { readBusinessDate } from './store.js';
import './register.js';

export const CLOCK_ACTOR_ID = 'system:business-date-clock';
const LEADER_LOCK = 'fineract_mod.business_date_clock';

export function clockPrincipal(tenantKey: string): Principal {
  return Object.freeze({ tenantKey, actorType: 'PLATFORM', actorId: CLOCK_ACTOR_ID, permissions: Object.freeze(['UPDATE_BUSINESS_DATE']), roles: [] });
}

export interface BusinessDateClockOptions {
  bus?: CommandBus;
  /** How often to check (default 60 s), so tenants roll within a minute of their midnight. */
  intervalMs?: number;
  now?: () => Date;
  /** Tenants to roll; defaults to ACTIVE and SUSPENDED tenants. */
  tenants?: () => Promise<Pick<TenantRecord, 'key' | 'timezone'>[]>;
  /** Connection for the leader lock; defaults to DATABASE_URL. */
  lockUrl?: string;
  /**
   * Called on the leader after each roll, with the tenants it serves: the close-of-business scheduler
   * hangs off this (P4) without the business date knowing about COB. Errors are logged, not retried here.
   */
  afterTick?: (tenants: readonly string[]) => void | Promise<void>;
}

export interface RollResult {
  tenant: string;
  from: string;
  to: string;
}

async function servingTenants(): Promise<Pick<TenantRecord, 'key' | 'timezone'>[]> {
  return (await listTenants()).filter((t) => t.status === 'ACTIVE' || t.status === 'SUSPENDED');
}

export class BusinessDateClock {
  private readonly bus: CommandBus;
  private readonly intervalMs: number;
  private readonly now: () => Date;
  private readonly tenants: () => Promise<Pick<TenantRecord, 'key' | 'timezone'>[]>;
  private readonly lockUrl: string;
  private readonly afterTick?: (tenants: readonly string[]) => void | Promise<void>;
  private lockClient?: pg.Client;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<unknown>;
  private stopped = true;

  constructor(options: BusinessDateClockOptions = {}) {
    this.bus = options.bus ?? commandBus;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.now = options.now ?? (() => new Date());
    this.tenants = options.tenants ?? servingTenants;
    this.lockUrl = options.lockUrl ?? config.database.url;
    this.afterTick = options.afterTick;
  }

  get isLeader(): boolean {
    return this.lockClient !== undefined;
  }

  /** Roll one tenant to today in its timezone if it is behind. Returns what changed, or undefined. */
  async rollTenant(tenant: Pick<TenantRecord, 'key' | 'timezone'>): Promise<RollResult | undefined> {
    const today = todayIn(tenant.timezone, this.now());
    const current = await withTenantTx(tenant.key, (tx) => readBusinessDate(tx));
    if (current >= today) return undefined;
    await this.bus.execute('UPDATE_BUSINESS_DATE', { type: 'BUSINESS_DATE', date: today }, { principal: clockPrincipal(tenant.key), idempotencyKey: `clock-${today}` });
    log.info('Business date rolled', { tenant: tenant.key, from: current, to: today });
    return { tenant: tenant.key, from: current, to: today };
  }

  /** One pass over every tenant. A failing tenant is logged and does not stop the others. */
  async rollAll(): Promise<RollResult[]> {
    const rolled: RollResult[] = [];
    for (const tenant of await this.tenants()) {
      try {
        const result = await this.rollTenant(tenant);
        if (result) rolled.push(result);
      } catch (err) {
        log.error('Business date roll failed; will retry', { tenant: tenant.key, err });
      }
    }
    return rolled;
  }

  /** Expire held maker-checker commands past their TTL in every tenant. Returns how many expired. */
  async expireHeldCommands(): Promise<number> {
    let expired = 0;
    for (const tenant of await this.tenants()) {
      try {
        const n = await expireRequests(tenant.key, this.now());
        if (n > 0) log.info('Held commands expired', { tenant: tenant.key, count: n });
        expired += n;
      } catch (err) {
        log.error('Expiring held commands failed; will retry', { tenant: tenant.key, err });
      }
    }
    return expired;
  }

  /** Try to become the leader. True when this clock holds (or already held) the lock. */
  async acquireLeadership(): Promise<boolean> {
    if (this.lockClient) return true;
    const client = new pg.Client({ connectionString: this.lockUrl, application_name: 'fineract-mod:business-date-clock' });
    client.on('error', (err) => {
      log.warn('Business date clock lost its leader connection', { err });
      if (this.lockClient === client) this.lockClient = undefined;
    });
    try {
      await client.connect();
      const { rows } = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [LEADER_LOCK]);
      if (rows[0]?.locked) {
        this.lockClient = client;
        client.on('end', () => {
          if (this.lockClient === client) this.lockClient = undefined;
        });
        return true;
      }
    } catch (err) {
      log.warn('Business date clock could not try for leadership', { err });
    }
    await client.end().catch(() => undefined);
    return false;
  }

  /** Give up leadership (the lock ends with the session). */
  async releaseLeadership(): Promise<void> {
    const client = this.lockClient;
    this.lockClient = undefined;
    await client?.end().catch(() => undefined);
  }

  /** Check every `intervalMs`: become leader if nobody is, and roll while leader. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = () => {
      if (this.stopped) return;
      this.ticking = (async () => {
        if (await this.acquireLeadership()) {
          await this.rollAll();
          await this.expireHeldCommands();
          const afterTick = this.afterTick;
          if (afterTick) {
            const tenants = (await this.tenants()).map((t) => t.key);
            await Promise.resolve()
              .then(() => afterTick(tenants))
              .catch((err: unknown) => log.error('Business date clock follow-up failed', { err }));
          }
        }
      })()
        .catch((err: unknown) => log.error('Business date clock tick failed', { err }))
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, this.intervalMs);
        });
    };
    tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.ticking;
    await this.releaseLeadership();
  }
}
