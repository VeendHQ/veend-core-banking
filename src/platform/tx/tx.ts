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
 */

import { QueryTypes, Transaction } from 'sequelize';
import config from '../../config/index.js';
import { quoteIdent } from '../db/pg.js';
import { getSequelize } from '../db/sequelize.js';
import { PLATFORM_SCHEMA, roleForTenant, schemaForTenant } from '../tenancy/tenant-key.js';
import { currentTx, tenantContext } from './context.js';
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

export interface TxHandle {
  readonly kind: 'tenant' | 'platform';
  readonly tenantKey?: string;
  readonly schema: string;
  /** The Sequelize transaction, for model calls that want it explicitly. */
  readonly transaction: Transaction;
  /** Run SQL with `$1..$n` bind parameters and return the rows. */
  query<R = Record<string, unknown>>(sql: string, bind?: readonly BindValue[]): Promise<R[]>;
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

class Tx implements TxHandle {
  private closed = false;

  constructor(
    readonly kind: 'tenant' | 'platform',
    readonly schema: string,
    readonly transaction: Transaction,
    readonly tenantKey?: string
  ) {}

  close(): void {
    this.closed = true;
  }

  private async raw(sql: string, bind: readonly BindValue[]): Promise<[unknown[], number | { rowCount?: number | null } | undefined]> {
    if (this.closed) throw new TxUsageError('This transaction has already finished; do not keep TxHandle references');
    if (changesRole(sql)) throw new TxUsageError('SQL inside a transaction must not change the role (ADR-003)');
    const result = await getSequelize().query(sql, {
      bind: bind.length ? (bind as unknown[]) : undefined,
      transaction: this.transaction,
      type: QueryTypes.RAW,
      raw: true
    });
    return result as unknown as [unknown[], number | { rowCount?: number | null } | undefined];
  }

  async query<R>(sql: string, bind: readonly BindValue[] = []): Promise<R[]> {
    const [rows] = await this.raw(sql, bind);
    return rows as R[];
  }

  async execute(sql: string, bind: readonly BindValue[] = []): Promise<number> {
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

interface TxSpec extends TxOptions {
  kind: 'tenant' | 'platform';
  schema: string;
  searchPath: string;
  tenantKey?: string;
  role?: string;
}

async function runTx<T>(spec: TxSpec, fn: (tx: TxHandle) => Promise<T>): Promise<T> {
  const sequelize = getSequelize();
  let handle: Tx | undefined;
  try {
    return await sequelize.transaction(
      { isolationLevel: (spec.isolationLevel ?? 'READ COMMITTED') as Transaction.ISOLATION_LEVELS },
      async (transaction) => {
        if (spec.role) {
          await sequelize.query(`SET LOCAL ROLE ${quoteIdent(spec.role)}`, { transaction, raw: true });
        }
        await sequelize.query(
          "SELECT set_config('search_path', $1, true), set_config('lock_timeout', $2, true), set_config('statement_timeout', $3, true)",
          {
            bind: [
              spec.searchPath,
              `${spec.lockTimeoutMs ?? config.database.lockTimeoutMs}ms`,
              `${spec.statementTimeoutMs ?? config.database.statementTimeoutMs}ms`
            ],
            transaction,
            type: QueryTypes.SELECT
          }
        );
        handle = new Tx(spec.kind, spec.schema, transaction, spec.tenantKey);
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
