/**
 * Managed transactions (G3, G4; ADR-002, ADR-003; processing §1 R1, R3–R5).
 *
 * `withTenantTx(tenant, fn)` opens one transaction on the tenant's schema and runs `fn` inside it:
 * - first statements: `SET LOCAL ROLE` (when tenant roles are on), then `search_path = t_<key>, platform`,
 *   `lock_timeout` (default 3 s) and `statement_timeout` (default 10 s), all transaction-local, so they
 *   are compatible with PgBouncer in transaction mode;
 * - a nested `withTenantTx` for the same tenant joins the open transaction instead of opening a second
 *   one, so repositories can call it freely; for another tenant it is refused;
 * - Sequelize models used anywhere inside `fn` join the transaction automatically (CLS, ./cls.ts);
 * - any error rolls everything back; lock timeouts, deadlocks and serialization failures surface as a
 *   retryable `TxConflictError` (HTTP 409);
 * - SQL that changes the role (`SET ROLE`, `RESET ROLE`, `RESET ALL`, `SET SESSION AUTHORIZATION`,
 *   `set_config('role', ...)`) is refused: PostgreSQL checks role switches against the session user,
 *   so inside the transaction such a statement could leave the tenant's role (ADR-003 amendment 2026-12-09).
 *
 * `withCapability(capability, fn)` (S11, ADR-011) runs part of an open tenant transaction under one
 * capability's role and schemas (`t_<key>__<cap>`, then `t_<key>__kernel`), then switches back. The
 * command bus wraps every handler of a command that names a capability in it, so a handler that
 * reaches another capability's table, or the core schema, fails with "permission denied".
 */

import { createHash } from 'node:crypto';
import { QueryTypes, Transaction } from 'sequelize';
import { assertCapability, roleForCapability, schemaForCapability, type Capability } from '../tenancy/capabilities.js';
import config from '../../config/index.js';
import { quoteIdent } from '../db/pg.js';
import { getSequelize } from '../db/sequelize.js';
import { PLATFORM_SCHEMA, roleForTenant, schemaForTenant } from '../tenancy/tenant-key.js';
import { currentContext, currentTx, tenantContext } from './context.js';
import { TxUsageError, translateDbError } from './errors.js';

export type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

export interface TxOptions {
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  isolationLevel?: IsolationLevel;
}

export interface TenantTxOptions extends TxOptions {
  tenant: string;
  /** Run under the tenant's DB role. Defaults to DB_ASSUME_TENANT_ROLE. */
  assumeRole?: boolean;
}

export type BindValue = string | number | bigint | boolean | null | Date | Buffer | readonly unknown[] | object;

export interface QueryOptions {
  /**
   * Reuse the rows of the same SELECT, with the same bind values and under the same role, run earlier in
   * this transaction, when nothing has been written or locked since (copies of the rows, so callers may
   * change them). For reads that several steps of one unit of work repeat, such as close of business
   * loading a loan in each of its steps. Any statement that writes, locks (`FOR UPDATE`, advisory locks)
   * or takes a sequence value forgets every remembered read; a reusable `FOR UPDATE` that is not
   * remembered forgets the others before it runs, so what is read after the lock is fresh.
   */
  reuse?: boolean;
}

export interface TxHandle {
  readonly kind: 'tenant' | 'platform';
  readonly tenantKey?: string;
  readonly schema: string;
  /** The Sequelize transaction, for model calls that want it explicitly. */
  readonly transaction: Transaction;
  /** Run SQL with `$1..$n` bind parameters and return the rows. */
  query<R = Record<string, unknown>>(sql: string, bind?: readonly BindValue[], options?: QueryOptions): Promise<R[]>;
  /** Run SQL and return the affected row count. */
  execute(sql: string, bind?: readonly BindValue[]): Promise<number>;
  /**
   * `SELECT ... FOR UPDATE` on rows by id, always in ascending id order so that two commands locking
   * the same rows cannot deadlock (R3). Returns the rows found.
   */
  lockForUpdate<R = Record<string, unknown>>(
    table: string,
    ids: ReadonlyArray<string | number | bigint>,
    options?: { nowait?: boolean }
  ): Promise<R[]>;
  /** Transaction-scoped advisory lock on an arbitrary key (released at commit or rollback). */
  advisoryLock(key: string): Promise<void>;
  /** Non-blocking variant; true when the lock was taken. */
  tryAdvisoryLock(key: string): Promise<boolean>;
}

const TABLE_NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/;

/**
 * Statements that would change the transaction's role. Anchored at a statement start (or after `;`) so
 * that `UPDATE x SET role = $1` on a column named "role" is not caught. A guard against mistakes, not a
 * SQL parser: values always go in as bind parameters, never into the SQL text.
 */
const ROLE_CHANGE =
  /(?:^|;)\s*(?:SET\s+(?:LOCAL\s+|SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)\b|RESET\s+(?:ROLE|ALL|SESSION\s+AUTHORIZATION)\b)|\bset_config\s*\(\s*'(?:role|session_authorization)'/i;

export function changesRole(sql: string): boolean {
  return ROLE_CHANGE.test(sql);
}

function qualifiedTable(table: string): string {
  if (!TABLE_NAME.test(table)) throw new TxUsageError(`Invalid table name "${table}"`);
  return table.split('.').map(quoteIdent).join('.');
}

function idOrder(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Where a transaction stands: the role and search_path its statements run under. */
interface TxScope {
  role?: string;
  searchPath: string;
  capability?: Capability;
}

/** The node-postgres client a Sequelize transaction holds. */
interface PgConnection {
  query(sql: string | { name?: string; text: string; values?: unknown[] }, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
  _invalid?: boolean;
}

/** A prepared statement's name: the same text always gets the same name (DB_PREPARED_STATEMENTS). */
const statementNames = new Map<string, string>();
function statementName(sql: string): string {
  let name = statementNames.get(sql);
  if (!name) {
    name = `fm_${createHash('sha1').update(sql).digest('hex').slice(0, 24)}`;
    if (statementNames.size < 10_000) statementNames.set(sql, name);
  }
  return name;
}

/** A SELECT that neither locks nor takes a sequence or setting: it cannot change what later reads see. */
const PLAIN_READ = /^\s*SELECT\b/i;
const NOT_PLAIN = /\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b|\b(?:nextval|setval|set_config|pg_(?:try_)?advisory\w*)\s*\(/i;
const LOCKING_READ = /\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i;

const readKey = (scope: TxScope, sql: string, bind: readonly BindValue[]): string =>
  JSON.stringify([scope.role ?? null, scope.searchPath, sql, bind], (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));

class Tx implements TxHandle {
  private closed = false;
  /** Rows of reusable reads (QueryOptions.reuse), forgotten on any write or lock. */
  private readonly reads = new Map<string, unknown[]>();
  /** The scope statements run under now; `withCapability` changes it and puts it back. */
  scope: TxScope;

  constructor(
    readonly kind: 'tenant' | 'platform',
    readonly schema: string,
    readonly transaction: Transaction,
    readonly tenantKey: string | undefined,
    readonly base: TxScope
  ) {
    this.scope = base;
  }

  close(): void {
    this.closed = true;
  }

  private async raw(sql: string, bind: readonly BindValue[]): Promise<[unknown[], number | { rowCount?: number | null } | undefined]> {
    if (this.closed) throw new TxUsageError('This transaction has already finished; do not keep TxHandle references');
    if (changesRole(sql)) throw new TxUsageError('SQL inside a transaction must not change the role (ADR-003)');
    // Two branches of one transaction running in parallel under different capabilities would share
    // one connection, and so one role: refuse instead of running a statement under the wrong one.
    if (currentContext()?.capability !== this.scope.capability) {
      throw new TxUsageError(
        `This statement belongs to ${currentContext()?.capability ?? 'the tenant core'} but the transaction is in ` +
          `${this.scope.capability ?? 'the tenant core'}: do not run capability scopes of one transaction in parallel`
      );
    }
    // Straight to the transaction's connection when Sequelize would send the statement unchanged (it
    // only unescapes `$$` and escapes NUL in strings for positional binds): its per-query work, a stack
    // capture included, was a fifth of a close-of-business worker's CPU (scripts/perf). Errors stay
    // node-postgres errors, which `sqlStateOf` and `constraintOf` read as they read Sequelize's.
    const connection = (this.transaction as unknown as { connection?: PgConnection }).connection;
    if (connection && !sql.includes('$$') && !bind.some((v) => typeof v === 'string' && v.includes('\0'))) {
      try {
        const values = bind.length ? (bind as unknown[]) : undefined;
        const result = await (config.database.preparedStatements
          ? connection.query({ name: statementName(sql), text: sql, ...(values ? { values } : {}) })
          : connection.query(sql, values));
        return [result.rows, result];
      } catch (err) {
        if ((err as { code?: unknown })?.code === 'ECONNRESET') connection._invalid = true;
        throw err;
      }
    }
    const result = await getSequelize().query(sql, {
      bind: bind.length ? (bind as unknown[]) : undefined,
      transaction: this.transaction,
      type: QueryTypes.RAW,
      raw: true
    });
    return result as unknown as [unknown[], number | { rowCount?: number | null } | undefined];
  }

  async query<R>(sql: string, bind: readonly BindValue[] = [], options: QueryOptions = {}): Promise<R[]> {
    const plain = PLAIN_READ.test(sql) && !NOT_PLAIN.test(sql);
    if (options.reuse && (plain || (PLAIN_READ.test(sql) && LOCKING_READ.test(sql)))) {
      const key = readKey(this.scope, sql, bind);
      const kept = this.reads.get(key);
      if (kept) return kept.map((r) => ({ ...(r as object) })) as R[];
      if (!plain) this.reads.clear();
      const [rows] = await this.raw(sql, bind);
      this.reads.set(key, rows);
      return (rows as object[]).map((r) => ({ ...r })) as R[];
    }
    if (!plain) this.reads.clear();
    const [rows] = await this.raw(sql, bind);
    return rows as R[];
  }

  async execute(sql: string, bind: readonly BindValue[] = []): Promise<number> {
    this.reads.clear();
    const [, meta] = await this.raw(sql, bind);
    // Sequelize reports INSERT as the affected-row count itself, other statements as the pg result.
    return typeof meta === 'number' ? meta : (meta?.rowCount ?? 0);
  }

  async lockForUpdate<R>(
    table: string,
    ids: ReadonlyArray<string | number | bigint>,
    options: { nowait?: boolean } = {}
  ): Promise<R[]> {
    if (ids.length === 0) return [];
    const sorted = [...new Set(ids.map((id) => BigInt(id)))].sort(idOrder).map(String);
    return this.query<R>(
      `SELECT * FROM ${qualifiedTable(table)} WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE${options.nowait ? ' NOWAIT' : ''}`,
      [sorted]
    );
  }

  async advisoryLock(key: string): Promise<void> {
    await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
  }

  async tryAdvisoryLock(key: string): Promise<boolean> {
    const [row] = await this.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [
      key
    ]);
    return row?.locked === true;
  }
}

const ISOLATION_LEVELS: ReadonlySet<string> = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);

interface TxSpec extends TxOptions {
  kind: 'tenant' | 'platform';
  schema: string;
  searchPath: string;
  tenantKey?: string;
  role?: string;
}

/**
 * Switch the open transaction's role and search_path. Platform-internal: it bypasses the role guard.
 * Both go in one round trip (close of business switches scope several times per loan): the search_path
 * is a list of identifiers this module built with `quoteIdent`, never caller input.
 */
async function applyScope(transaction: Transaction, scope: TxScope, previous?: TxScope): Promise<void> {
  const statements: string[] = [];
  if (scope.role !== previous?.role && scope.role) statements.push(`SET LOCAL ROLE ${quoteIdent(scope.role)}`);
  if (scope.searchPath !== previous?.searchPath) statements.push(`SET LOCAL search_path TO ${scope.searchPath}`);
  if (statements.length > 0) await getSequelize().query(statements.join('; '), { transaction, raw: true });
}

async function runTx<T>(spec: TxSpec, fn: (tx: TxHandle) => Promise<T>): Promise<T> {
  const sequelize = getSequelize();
  let handle: Tx | undefined;
  try {
    const isolationLevel = spec.isolationLevel ?? 'READ COMMITTED';
    if (!ISOLATION_LEVELS.has(isolationLevel)) throw new TxUsageError(`Unknown isolation level "${String(isolationLevel)}"`);
    // The isolation level goes with the setup statement below, so Sequelize sends no SET TRANSACTION of its own.
    return await sequelize.transaction(
      {},
      async (transaction) => {
        const base: TxScope = { role: spec.role, searchPath: spec.searchPath };
        // One round trip: role, search_path (identifiers quoted here) and the two timeouts (integers).
        const lockTimeoutMs = Math.trunc(spec.lockTimeoutMs ?? config.database.lockTimeoutMs);
        const statementTimeoutMs = Math.trunc(spec.statementTimeoutMs ?? config.database.statementTimeoutMs);
        if (!Number.isSafeInteger(lockTimeoutMs) || !Number.isSafeInteger(statementTimeoutMs) || lockTimeoutMs < 0 || statementTimeoutMs < 0) {
          throw new TxUsageError('Transaction timeouts must be non-negative integers of milliseconds');
        }
        await sequelize.query(
          [
            `SET TRANSACTION ISOLATION LEVEL ${isolationLevel}`,
            ...(base.role ? [`SET LOCAL ROLE ${quoteIdent(base.role)}`] : []),
            `SET LOCAL search_path TO ${spec.searchPath}`,
            `SET LOCAL lock_timeout = ${lockTimeoutMs}`,
            `SET LOCAL statement_timeout = ${statementTimeoutMs}`
          ].join('; '),
          { transaction, raw: true }
        );
        handle = new Tx(spec.kind, spec.schema, transaction, spec.tenantKey, base);
        const tx = handle;
        return tenantContext.run({ tenantKey: spec.tenantKey, schema: spec.schema, tx }, () => fn(tx));
      }
    );
  } catch (err) {
    throw translateDbError(err);
  } finally {
    handle?.close();
  }
}

/** One transaction on one tenant's schema. Joins the open transaction when called inside one. */
export async function withTenantTx<T>(tenant: string | TenantTxOptions, fn: (tx: TxHandle) => Promise<T>): Promise<T> {
  const options: TenantTxOptions = typeof tenant === 'string' ? { tenant } : tenant;
  let schema: string;
  try {
    schema = schemaForTenant(options.tenant);
  } catch (err) {
    throw new TxUsageError((err as Error).message);
  }

  const open = currentTx();
  if (open) {
    if (open.kind !== 'tenant' || open.tenantKey !== options.tenant) {
      throw new TxUsageError(
        `Cannot use tenant "${options.tenant}" inside a transaction on ${open.tenantKey ? `tenant "${open.tenantKey}"` : open.schema}`
      );
    }
    return fn(open);
  }

  const assumeRole = options.assumeRole ?? config.database.assumeTenantRole;
  return runTx(
    {
      ...options,
      kind: 'tenant',
      schema,
      tenantKey: options.tenant,
      searchPath: `${quoteIdent(schema)}, ${quoteIdent(PLATFORM_SCHEMA)}`,
      role: assumeRole ? roleForTenant(options.tenant) : undefined
    },
    fn
  );
}

/** One transaction on the platform schema (tenant registry, OAuth clients, jobs). */
export async function withPlatformTx<T>(fn: (tx: TxHandle) => Promise<T>, options: TxOptions = {}): Promise<T> {
  const open = currentTx();
  if (open) {
    if (open.kind !== 'platform') {
      throw new TxUsageError(`Cannot open a platform transaction inside a transaction on tenant "${open.tenantKey}"`);
    }
    return fn(open);
  }
  return runTx({ ...options, kind: 'platform', schema: PLATFORM_SCHEMA, searchPath: quoteIdent(PLATFORM_SCHEMA) }, fn);
}

/**
 * Run `fn` inside the open tenant transaction under `capability`'s DB role (when tenant roles are on)
 * with search_path `t_<key>__<capability>, t_<key>__kernel` (S11, ADR-011), then switch back to what
 * was in force before, so the caller's later statements (the bus's audit and outbox writes) run as
 * before. Nested calls stack: a kernel contract that hands work to a product engine can switch to the
 * engine's capability and back.
 *
 * Not a security boundary against hostile code (see the role-guard note above); it makes an accidental
 * cross-capability read or write fail with "permission denied" (42501). If `fn` fails the transaction is
 * normally rolled back; the scope is still restored when the connection allows it.
 */
export async function withCapability<T>(capability: Capability, fn: (tx: TxHandle) => Promise<T>): Promise<T> {
  assertCapability(capability);
  const tx = currentTx();
  if (!(tx instanceof Tx) || tx.kind !== 'tenant' || !tx.tenantKey) {
    throw new TxUsageError(`withCapability("${capability}") must run inside a tenant transaction`);
  }
  const store = currentContext();
  if (store?.capability !== tx.scope.capability) {
    throw new TxUsageError('Capability scopes of one transaction must not run in parallel');
  }
  if (tx.scope.capability === capability) return fn(tx);

  const previous = tx.scope;
  const own = quoteIdent(schemaForCapability(tx.tenantKey, capability));
  const next: TxScope = {
    capability,
    role: tx.base.role ? roleForCapability(tx.tenantKey, capability) : undefined,
    searchPath: capability === 'kernel' ? own : `${own}, ${quoteIdent(schemaForCapability(tx.tenantKey, 'kernel'))}`
  };
  // Claim the scope before the first await, so a parallel branch is refused at once (check above).
  tx.scope = next;
  try {
    await applyScope(tx.transaction, next, previous);
  } catch (err) {
    tx.scope = previous;
    throw translateDbError(err);
  }
  let failed = false;
  try {
    return await tenantContext.run({ ...store, schema: tx.schema, capability }, () => fn(tx));
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    try {
      await applyScope(tx.transaction, previous, next);
      tx.scope = previous;
    } catch (restoreErr) {
      // After a failed statement the transaction is aborted and accepts no commands until rollback;
      // nothing can run in it anyway, so the original error is the one to report.
      if (!failed) throw translateDbError(restoreErr);
    }
  }
}
