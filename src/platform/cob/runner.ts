/**
 * The close-of-business runner (05-modules/cob-jobs.md FR-COB-01..06, BR-COB-08/09; processing §5).
 *
 * - **Items.** Each item (a loan, ...) is closed in its own transaction: every registered step in order,
 *   each under its capability's role, then the item's `cob_item` stamp. A failure rolls back that item
 *   only; it is recorded in `cob_item_failure` and the run fails, to be retried. An item already stamped
 *   for the date is skipped, so a retry, a restart or a second process never closes it twice.
 * - **Partitions.** A run's items are split by target into id ranges when it starts. Any process claims
 *   an open partition with SKIP LOCKED: PENDING, or RUNNING with an expired claim (the process that held it
 *   died; `leaseMs`). Several claim loops run at once (`concurrency`).
 * - **Finishing.** When no partition is open, the run fails if any item failed; otherwise the tenant
 *   steps run (the trial-balance check, ...) and the run succeeds with `cob.completed`.
 * - **Locks (BR-COB-09).** An item is closed under a transaction-scoped advisory lock on it, which an
 *   online command on the same item also takes (inline COB): the command waits up to the lock timeout
 *   (3 s), then answers 409, as Fineract's COB filter does.
 * - **Inline COB (FR-COB-05).** Before a command that names an item, the bus closes the item for the
 *   latest started COB date if it lags behind it and is eligible then, in the command's transaction and
 *   under its command id.
 */

import { hostname } from 'node:os';
import log from '../../services/logger/index.js';
import { readBusinessDate } from '../business-date/store.js';
import { findConfiguration, type Configuration } from '../configuration/store.js';
import type { Principal } from '../iam/principal.js';
import { addOutboxEvents, checkEvent, type OutboxEventInput } from '../outbox/index.js';
import { sqlStateOf, translateDbError, TxConflictError } from '../tx/errors.js';
import { withCapability, withTenantTx, type TxHandle } from '../tx/index.js';
import { cobRegistry, setInlineCob, type CobItemContext, type CobRegistry } from './registry.js';

/** Statement timeout for the run's closing transaction, which runs the tenant steps (FR-COB-04). */
export const COB_TENANT_STEP_TIMEOUT_MS = 600_000;

export const COB_ACTOR_ID = 'system:cob';

/** The principal COB runs as: a platform actor that may start and retry runs. */
export function cobPrincipal(tenantKey: string): Principal {
  return Object.freeze({ tenantKey, actorType: 'PLATFORM', actorId: COB_ACTOR_ID, permissions: Object.freeze(['EXECUTE_COB']), roles: [] });
}

export type CobRunStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED';

export interface CobRun {
  id: number;
  cobDate: string;
  status: CobRunStatus;
  commandId: number;
  startedAt: string;
  finishedAt?: string;
  itemsTotal: number;
  itemsDone: number;
  itemsFailed: number;
  stats: Record<string, unknown>;
}

export interface CobPartition {
  runId: number;
  target: string;
  idx: number;
  fromId: number;
  toId: number;
  items: number;
  status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED';
  attempts: number;
}

export interface CobItemFailure {
  target: string;
  itemId: number;
  step?: string;
  code?: string;
  message: string;
  attempts: number;
}

interface RunRow {
  id: string;
  cob_date: string;
  status: CobRunStatus;
  command_id: string;
  started_at: Date;
  finished_at: Date | null;
  items_total: number;
  items_done: number;
  items_failed: number;
  stats: Record<string, unknown>;
}

const RUN_COLUMNS = `id, to_char(cob_date, 'YYYY-MM-DD') AS cob_date, status, command_id, started_at, finished_at, items_total, items_done, items_failed, stats`;

const run = (r: RunRow): CobRun => ({
  id: Number(r.id),
  cobDate: r.cob_date,
  status: r.status,
  commandId: Number(r.command_id),
  startedAt: r.started_at.toISOString(),
  ...(r.finished_at ? { finishedAt: r.finished_at.toISOString() } : {}),
  itemsTotal: r.items_total,
  itemsDone: r.items_done,
  itemsFailed: r.items_failed,
  stats: r.stats
});

export async function findRun(tx: TxHandle, cobDate: string): Promise<CobRun | undefined> {
  const [row] = await tx.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM cob_run WHERE cob_date = $1`, [cobDate]);
  return row ? run(row) : undefined;
}

export async function latestRun(tx: TxHandle): Promise<CobRun | undefined> {
  const [row] = await tx.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM cob_run ORDER BY cob_date DESC LIMIT 1`);
  return row ? run(row) : undefined;
}

export async function listRuns(tx: TxHandle, range: { from?: string; to?: string } = {}): Promise<CobRun[]> {
  const rows = await tx.query<RunRow>(
    `SELECT ${RUN_COLUMNS} FROM cob_run WHERE ($1::date IS NULL OR cob_date >= $1::date) AND ($2::date IS NULL OR cob_date <= $2::date) ORDER BY cob_date DESC LIMIT 400`,
    [range.from ?? null, range.to ?? null]
  );
  return rows.map(run);
}

export async function runPartitions(tx: TxHandle, runId: number): Promise<CobPartition[]> {
  const rows = await tx.query<{ target: string; idx: number; from_id: string; to_id: string; items: number; status: CobPartition['status']; attempts: number }>(
    'SELECT target, idx, from_id, to_id, items, status, attempts FROM cob_partition WHERE run_id = $1 ORDER BY target, idx',
    [runId]
  );
  return rows.map((r) => ({ runId, target: r.target, idx: r.idx, fromId: Number(r.from_id), toId: Number(r.to_id), items: r.items, status: r.status, attempts: r.attempts }));
}

export async function runFailures(tx: TxHandle, runId: number): Promise<CobItemFailure[]> {
  const rows = await tx.query<{ target: string; item_id: string; step: string | null; error: { code?: string; message: string }; attempts: number }>(
    'SELECT target, item_id, step, error, attempts FROM cob_item_failure WHERE run_id = $1 ORDER BY target, item_id',
    [runId]
  );
  return rows.map((r) => ({
    target: r.target,
    itemId: Number(r.item_id),
    ...(r.step !== null ? { step: r.step } : {}),
    ...(r.error.code ? { code: r.error.code } : {}),
    message: r.error.message,
    attempts: r.attempts
  }));
}

export async function cobPaused(tx: TxHandle): Promise<boolean> {
  const [row] = await tx.query<{ paused: boolean }>('SELECT paused FROM cob_control WHERE id = 1');
  return row?.paused ?? false;
}

/** The item's lock: COB and an online command on the same item serialise on it (BR-COB-09). */
const itemLock = (tenantKey: string, target: string, itemId: number) => `cob:${tenantKey}:${target}:${itemId}`;

/**
 * An online command could not take an item's COB lock within the lock timeout, because COB (or another
 * command) holds it (BR-COB-09). Retryable; the Fineract API maps a LOAN item to Fineract's 409
 * `error.msg.loan.locked`.
 */
export class CobItemLockedError extends TxConflictError {
  constructor(
    readonly target: string,
    readonly itemId: number,
    options?: { cause?: unknown }
  ) {
    super('LOCK_TIMEOUT', `${target} ${itemId} is locked by the close of business`, options);
    this.name = 'CobItemLockedError';
  }
}

/** Thrown inside an item's transaction when its steps fail: names the step for the failure record. */
class CobStepError extends Error {
  constructor(
    readonly step: string,
    readonly failure: unknown
  ) {
    super(failure instanceof Error ? failure.message : String(failure));
  }
}

/**
 * Close one item for `cobDate` in the caller's transaction: its steps in order, then its stamp. Skips an
 * item already closed for the date. Returns whether it ran.
 */
/** The tenant settings a target's steps name, by name (read under the tenant core's role). */
export async function stepSettings(tx: TxHandle, registry: CobRegistry, target: string): Promise<Map<string, Configuration>> {
  const settings = new Map<string, Configuration>();
  for (const name of new Set(registry.steps(target).flatMap((s) => s.settings ?? []))) {
    const setting = await findConfiguration(tx, { name });
    if (setting) settings.set(name, setting);
  }
  return settings;
}

export async function closeItem(
  registry: CobRegistry,
  base: Omit<CobItemContext, 'lastCobDate' | 'settings'>,
  options: { lock?: boolean; settings?: ReadonlyMap<string, Configuration> } = {}
): Promise<boolean> {
  const { tx, tenantKey, target, itemId, cobDate } = base;
  if (options.lock !== false) {
    try {
      await tx.advisoryLock(itemLock(tenantKey, target, itemId));
    } catch (err) {
      if (sqlStateOf(err) === '55P03') throw new CobItemLockedError(target, itemId, { cause: err });
      throw err;
    }
  }
  const [stamp] = await tx.query<{ last_cob_date: string }>(
    "SELECT to_char(last_cob_date, 'YYYY-MM-DD') AS last_cob_date FROM cob_item WHERE target = $1 AND item_id = $2",
    [target, itemId]
  );
  if (stamp && stamp.last_cob_date >= cobDate) return false;
  const definition = registry.target(target);
  const steps = registry.steps(target);
  // Settings first: steps run under their capability's role, which cannot read the settings table. The
  // runner reads them once per partition; inline COB reads them here.
  const settings = options.settings ?? (await stepSettings(tx, registry, target));
  const ctx: CobItemContext = { ...base, settings, ...(stamp ? { lastCobDate: stamp.last_cob_date } : {}) };
  // Consecutive steps of one capability share one switch into its role (a loan's steps are all
  // lending's), and the target's hold check joins the first group when it is the same capability's.
  let heldChecked = !definition?.held;
  if (!heldChecked && (steps.length === 0 || steps[0]!.capability !== definition!.capability)) {
    if (await withCapability(definition!.capability, () => definition!.held!(tx, itemId))) return false;
    heldChecked = true;
  }
  for (let i = 0; i < steps.length; ) {
    const capability = steps[i]!.capability;
    let end = i;
    while (end < steps.length && steps[end]!.capability === capability) end++;
    const group = steps.slice(i, end);
    const held = await withCapability(capability, async () => {
      if (!heldChecked) {
        heldChecked = true;
        if (await definition!.held!(tx, itemId)) return true;
      }
      for (const step of group) {
        try {
          await step.run(ctx);
        } catch (err) {
          throw new CobStepError(step.name, err);
        }
      }
      return false;
    });
    if (held) return false;
    i = end;
  }
  await tx.execute(
    `INSERT INTO cob_item (target, item_id, last_cob_date) VALUES ($1, $2, $3)
     ON CONFLICT (target, item_id) DO UPDATE SET last_cob_date = EXCLUDED.last_cob_date`,
    [target, itemId, cobDate]
  );
  return true;
}

/** Attempts per item when it loses a deadlock or a lock wait to another transaction (then it is a failure). */
export const COB_ITEM_ATTEMPTS = 3;

const conflictOf = (err: unknown): boolean => {
  const cause = err instanceof CobStepError ? err.failure : err;
  return (cause instanceof TxConflictError ? cause : translateDbError(cause)) instanceof TxConflictError;
};

/**
 * Run an item's transaction again when it was rolled back for a deadlock, a lock timeout or a
 * serialization failure: two items (or an item and an online command) that meet on shared rows, such as
 * the GL balance stripes, are ordinary under concurrency, and the retry runs on fresh data.
 */
async function retryingConflicts<T>(fn: () => Promise<T>, item: Record<string, unknown>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= COB_ITEM_ATTEMPTS || !conflictOf(err)) throw err;
      log.warn('COB item retried after a conflict', { ...item, attempt, ...errorOf(err) });
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.floor(Math.random() * 30)));
    }
  }
}

const errorOf = (err: unknown): { step?: string; code?: string; message: string } => {
  const cause = err instanceof CobStepError ? err.failure : err;
  const code = (cause as { code?: unknown })?.code;
  return {
    ...(err instanceof CobStepError ? { step: err.step } : {}),
    ...(typeof code === 'string' ? { code } : {}),
    message: cause instanceof Error ? cause.message : String(cause)
  };
};

export interface CobRunnerOptions {
  registry?: CobRegistry;
  /** Claim loops per process. */
  concurrency?: number;
  /** A RUNNING partition claimed longer ago than this is taken over (its process died). */
  leaseMs?: number;
  /** Names this process in claims. */
  workerId?: string;
  /** For tests: called before each item, outside its transaction; throwing aborts the claim loop (a crash). */
  beforeItem?: (target: string, itemId: number) => void | Promise<void>;
}

export class CobRunner {
  readonly registry: CobRegistry;
  private readonly concurrency: number;
  private readonly leaseMs: number;
  private readonly workerId: string;
  private readonly beforeItem?: CobRunnerOptions['beforeItem'];
  private stopping = false;

  constructor(options: CobRunnerOptions = {}) {
    this.registry = options.registry ?? cobRegistry;
    this.concurrency = Math.max(1, options.concurrency ?? 4);
    this.leaseMs = options.leaseMs ?? 15 * 60_000;
    this.workerId = options.workerId ?? `${hostname()}:${process.pid}`;
    this.beforeItem = options.beforeItem;
  }

  /**
   * Stop claiming (shutdown): each claim loop ends after its current item and hands its partition back
   * as PENDING, so another process (or the next tick) carries on without waiting out the lease.
   */
  stop(): void {
    this.stopping = true;
  }

  /**
   * Work on a RUNNING run until no partition is left to claim, then finish it if nothing is open. Returns
   * the run as it stands (still RUNNING when another process holds a partition).
   */
  async process(tenantKey: string, cobDate: string): Promise<CobRun> {
    const current = await withTenantTx(tenantKey, (tx) => findRun(tx, cobDate));
    if (!current) throw new Error(`No COB run for ${cobDate}`);
    if (current.status !== 'RUNNING') return current;
    await Promise.all(Array.from({ length: this.concurrency }, () => this.claimLoop(tenantKey, current)));
    return this.finish(tenantKey, current.id);
  }

  private async claimLoop(tenantKey: string, current: CobRun): Promise<void> {
    for (;;) {
      if (this.stopping) return;
      const partition = await withTenantTx(tenantKey, async (tx) => {
        const [row] = await tx.query<{ target: string; idx: number; from_id: string; to_id: string }>(
          `UPDATE cob_partition p SET status = 'RUNNING', attempts = p.attempts + 1, claimed_by = $2, claimed_at = clock_timestamp()
            WHERE (p.run_id, p.target, p.idx) = (
              SELECT run_id, target, idx FROM cob_partition
               WHERE run_id = $1 AND (status = 'PENDING' OR (status = 'RUNNING' AND claimed_at < clock_timestamp() - make_interval(secs => $3)))
               ORDER BY target, idx LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING p.target, p.idx, p.from_id, p.to_id`,
          [current.id, this.workerId, this.leaseMs / 1000]
        );
        return row;
      });
      if (!partition) return;
      const failed = await this.processPartition(tenantKey, current, partition.target, partition.idx, Number(partition.from_id), Number(partition.to_id));
      if (failed === 'LOST') {
        // Another process took the partition over (this one looked dead): it finishes it.
        log.warn('COB partition taken over by another process', { tenant: tenantKey, cobDate: current.cobDate, target: partition.target, idx: partition.idx });
        continue;
      }
      if (failed === 'STOPPED') {
        await withTenantTx(tenantKey, (tx) =>
          tx.execute(
            "UPDATE cob_partition SET status = 'PENDING', claimed_by = NULL, claimed_at = NULL WHERE run_id = $1 AND target = $2 AND idx = $3 AND claimed_by = $4",
            [current.id, partition.target, partition.idx, this.workerId]
          )
        );
        return;
      }
      await withTenantTx(tenantKey, (tx) =>
        tx.execute(
          "UPDATE cob_partition SET status = $4, finished_at = clock_timestamp() WHERE run_id = $1 AND target = $2 AND idx = $3 AND claimed_by = $5 AND status = 'RUNNING'",
          [current.id, partition.target, partition.idx, failed > 0 ? 'FAILED' : 'SUCCEEDED', this.workerId]
        )
      );
    }
  }

  /**
   * Close each eligible item of the range in its own transaction; returns how many failed, STOPPED, or
   * LOST when another process took the partition over. The claim is renewed as items close (every third
   * of the lease), so a slow but live process keeps its partition: only a dead one's is taken over. (The
   * P4 performance run, on a machine that was swapping, had partitions outlive the lease and two processes
   * closing the same loans in lockstep.)
   */
  private async processPartition(
    tenantKey: string,
    current: CobRun,
    targetName: string,
    idx: number,
    fromId: number,
    toId: number
  ): Promise<number | 'STOPPED' | 'LOST'> {
    const target = this.registry.target(targetName);
    if (!target) throw new Error(`COB target ${targetName} is not registered in this process`);
    const ids = await withTenantTx(tenantKey, () => withCapability(target.capability, (tx) => target.eligible(tx, current.cobDate, { fromId, toId })));
    const principal = cobPrincipal(tenantKey);
    // Read once per partition: a setting changed during the run applies from the next partition. Items of
    // this range that failed earlier in the run (a retry) have their failure record removed when they close.
    const { settings, failedBefore } = await withTenantTx(tenantKey, async (tx) => ({
      settings: await stepSettings(tx, this.registry, targetName),
      failedBefore: new Set(
        (
          await tx.query<{ item_id: string }>('SELECT item_id FROM cob_item_failure WHERE run_id = $1 AND target = $2 AND item_id BETWEEN $3 AND $4', [
            current.id,
            targetName,
            fromId,
            toId
          ])
        ).map((r) => Number(r.item_id))
      )
    }));
    let failed = 0;
    let renewed = Date.now();
    for (const itemId of ids) {
      if (this.stopping) return 'STOPPED';
      if (Date.now() - renewed > this.leaseMs / 3) {
        const kept = await withTenantTx(tenantKey, (tx) =>
          tx.execute(
            "UPDATE cob_partition SET claimed_at = clock_timestamp() WHERE run_id = $1 AND target = $2 AND idx = $3 AND claimed_by = $4 AND status = 'RUNNING'",
            [current.id, targetName, idx, this.workerId]
          )
        );
        if (kept === 0) return 'LOST';
        renewed = Date.now();
      }
      await this.beforeItem?.(targetName, itemId);
      try {
        await retryingConflicts(() => withTenantTx(tenantKey, async (tx) => {
          const events: OutboxEventInput[] = [];
          const businessDate = await readBusinessDate(tx);
          const ran = await closeItem(this.registry, {
            tx,
            tenantKey,
            target: targetName,
            itemId,
            cobDate: current.cobDate,
            businessDate,
            commandId: current.commandId,
            principal,
            inline: false,
            emit: (event) => {
              checkEvent(event);
              events.push(event);
            }
          }, { settings });
          if (ran) {
            if (failedBefore.has(itemId)) {
              await tx.execute('DELETE FROM cob_item_failure WHERE run_id = $1 AND target = $2 AND item_id = $3', [current.id, targetName, itemId]);
            }
            await addOutboxEvents(tx, events, { commandId: current.commandId, businessDate });
          }
        }), { tenant: tenantKey, cobDate: current.cobDate, target: targetName, itemId });
      } catch (err) {
        failed++;
        const error = errorOf(err);
        log.error('COB item failed', { tenant: tenantKey, cobDate: current.cobDate, target: targetName, itemId, ...error });
        await withTenantTx(tenantKey, (tx) =>
          tx.execute(
            `INSERT INTO cob_item_failure (run_id, target, item_id, step, error) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (run_id, target, item_id) DO UPDATE SET step = EXCLUDED.step, error = EXCLUDED.error, failed_at = now(), attempts = cob_item_failure.attempts + 1`,
            [current.id, targetName, itemId, error.step ?? null, JSON.stringify({ ...(error.code ? { code: error.code } : {}), message: error.message })]
          )
        );
      }
    }
    return failed;
  }

  /** Finish the run once no partition is open: FAILED if an item failed, else the tenant steps and SUCCEEDED. */
  private async finish(tenantKey: string, runId: number): Promise<CobRun> {
    // The tenant steps work set-wise over the whole portfolio (report snapshots, the trial-balance check),
    // so the closing transaction gets a longer statement timeout than a command's.
    return withTenantTx({ tenant: tenantKey, statementTimeoutMs: COB_TENANT_STEP_TIMEOUT_MS }, async (tx) => {
      const [locked] = await tx.query<RunRow>(`SELECT ${RUN_COLUMNS} FROM cob_run WHERE id = $1 FOR UPDATE`, [runId]);
      const current = run(locked!);
      if (current.status !== 'RUNNING') return current;
      const [counts] = await tx.query<{ open: number; failed_items: number }>(
        `SELECT (SELECT count(*)::int FROM cob_partition WHERE run_id = $1 AND status IN ('PENDING', 'RUNNING')) AS open,
                (SELECT count(*)::int FROM cob_item_failure WHERE run_id = $1) AS failed_items`,
        [runId]
      );
      if (counts!.open > 0) return current;
      const failedItems = counts!.failed_items;
      const done = Math.max(0, current.itemsTotal - failedItems);
      const businessDate = await readBusinessDate(tx);
      if (failedItems > 0) {
        await tx.execute("UPDATE cob_run SET status = 'FAILED', finished_at = clock_timestamp(), items_done = $2, items_failed = $3 WHERE id = $1", [runId, done, failedItems]);
        log.error('COB run failed', { tenant: tenantKey, cobDate: current.cobDate, failedItems });
        await addOutboxEvents(tx, [{ type: 'cob.failed', data: { cobDate: current.cobDate, runId, failedItems } }], { commandId: current.commandId, businessDate });
        return (await findRun(tx, current.cobDate))!;
      }
      const stats: Record<string, unknown> = { ...current.stats };
      for (const step of this.registry.tenantSteps()) {
        const context = { tx, tenantKey, cobDate: current.cobDate, runId, stats };
        await (step.capability ? withCapability(step.capability, () => step.run(context)) : step.run(context));
      }
      await tx.execute("UPDATE cob_run SET status = 'SUCCEEDED', finished_at = clock_timestamp(), items_done = $2, items_failed = 0, stats = $3 WHERE id = $1", [
        runId,
        done,
        JSON.stringify(stats)
      ]);
      await addOutboxEvents(tx, [{ type: 'cob.completed', data: { cobDate: current.cobDate, runId, items: done, stats } }], { commandId: current.commandId, businessDate });
      log.info('COB run succeeded', { tenant: tenantKey, cobDate: current.cobDate, items: done });
      return (await findRun(tx, current.cobDate))!;
    });
  }
}

/**
 * Inline COB (FR-COB-05): close the item for the latest started COB date, in the command's transaction,
 * when it lags behind it and was eligible then. No run yet, no inline COB.
 */
export function installInlineCob(registry: CobRegistry = cobRegistry): void {
  setInlineCob(async (base) => {
    const { tx, target: targetName, itemId } = base;
    const target = registry.target(targetName);
    if (!target || registry.steps(targetName).length === 0) return;
    const latest = await latestRun(tx);
    if (!latest) return;
    const eligible = await withCapability(target.capability, (t) => target.eligible(t, latest.cobDate, { fromId: itemId, toId: itemId }));
    if (!eligible.includes(itemId)) return;
    await closeItem(registry, { ...base, cobDate: latest.cobDate, inline: true });
  });
}
