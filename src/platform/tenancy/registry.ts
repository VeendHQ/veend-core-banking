/**
 * Tenant registry: `platform.tenant` (platform-core §5, security-tenancy §4, ADR-003, ADR-010).
 *
 * Status lifecycle:
 *
 *   PROVISIONING ──▶ ACTIVE ◀──▶ SUSPENDED
 *                      │             │
 *                      └──▶ CLOSED ◀─┘     (CLOSED is final; the schema and its data stay)
 *
 * Only the provisioner moves a tenant out of PROVISIONING. Requests are served for ACTIVE tenants, and
 * reads only for SUSPENDED ones (platform-core §12); see ./resolve.ts.
 */

import { withPlatformTx } from '../tx/index.js';
import { schemaForTenant } from './tenant-key.js';

export const TENANT_STATUSES = ['PROVISIONING', 'ACTIVE', 'SUSPENDED', 'CLOSED'] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];

/** ADR-010 tenant types; they gate module routes and COB steps from the slices that add those. */
export const TENANT_TYPES = ['LENDER', 'TREASURY', 'BANK'] as const;
export type TenantType = (typeof TENANT_TYPES)[number];

export interface TenantRecord {
  readonly key: string;
  readonly schema: string;
  readonly name: string;
  readonly type: TenantType;
  readonly status: TenantStatus;
  readonly timezone: string;
  readonly baseCurrency: string;
  readonly sandboxOf: string | null;
  readonly config: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface NewTenant {
  key: string;
  name: string;
  type: TenantType;
  timezone: string;
  baseCurrency: string;
  sandboxOf?: string | null;
  config?: Record<string, unknown>;
}

/** A status change the lifecycle does not allow. */
export class TenantStateError extends Error {
  readonly name = 'TenantStateError';
  constructor(
    readonly key: string,
    readonly from: TenantStatus | undefined,
    readonly to: TenantStatus
  ) {
    super(from ? `Tenant "${key}" cannot go from ${from} to ${to}` : `Tenant "${key}" does not exist`);
  }
}

const TRANSITIONS: Record<TenantStatus, readonly TenantStatus[]> = {
  PROVISIONING: ['ACTIVE'],
  ACTIVE: ['SUSPENDED', 'CLOSED'],
  SUSPENDED: ['ACTIVE', 'CLOSED'],
  CLOSED: []
};

export function canTransition(from: TenantStatus, to: TenantStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

interface TenantRow {
  key: string;
  schema: string;
  name: string;
  type: TenantType;
  status: TenantStatus;
  timezone: string;
  base_currency: string;
  sandbox_of: string | null;
  config: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = 'key, schema, name, type, status, timezone, base_currency, sandbox_of, config, created_at, updated_at';

function toRecord(row: TenantRow): TenantRecord {
  return Object.freeze({
    key: row.key,
    schema: row.schema,
    name: row.name,
    type: row.type,
    status: row.status,
    timezone: row.timezone,
    baseCurrency: row.base_currency,
    sandboxOf: row.sandbox_of,
    config: Object.freeze({ ...(row.config ?? {}) }),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  });
}

export async function findTenant(key: string): Promise<TenantRecord | undefined> {
  const rows = await withPlatformTx((tx) => tx.query<TenantRow>(`SELECT ${COLUMNS} FROM tenant WHERE key = $1`, [key]));
  return rows[0] ? toRecord(rows[0]) : undefined;
}

export async function listTenants(): Promise<TenantRecord[]> {
  const rows = await withPlatformTx((tx) => tx.query<TenantRow>(`SELECT ${COLUMNS} FROM tenant ORDER BY key`));
  return rows.map(toRecord);
}

/**
 * Register a tenant in PROVISIONING. When the key is taken, nothing changes and the existing row is
 * returned with `inserted: false` (concurrent provisioning of one key is safe).
 */
export async function insertTenant(tenant: NewTenant): Promise<{ tenant: TenantRecord; inserted: boolean }> {
  const schema = schemaForTenant(tenant.key);
  const result = await withPlatformTx(async (tx) => {
    const inserted = await tx.query<TenantRow>(
      `INSERT INTO tenant (key, schema, name, type, status, timezone, base_currency, sandbox_of, config)
       VALUES ($1, $2, $3, $4, 'PROVISIONING', $5, $6, $7, $8::jsonb)
       ON CONFLICT (key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        tenant.key,
        schema,
        tenant.name,
        tenant.type,
        tenant.timezone,
        tenant.baseCurrency,
        tenant.sandboxOf ?? null,
        JSON.stringify(tenant.config ?? {})
      ]
    );
    if (inserted[0]) return { row: inserted[0], inserted: true };
    const [existing] = await tx.query<TenantRow>(`SELECT ${COLUMNS} FROM tenant WHERE key = $1`, [tenant.key]);
    return { row: existing, inserted: false };
  });
  tenantDirectory.invalidate(tenant.key);
  return { tenant: toRecord(result.row), inserted: result.inserted };
}

/** Move a tenant along its lifecycle. Setting the status it already has is a no-op. */
export async function setTenantStatus(key: string, to: TenantStatus): Promise<TenantRecord> {
  const row = await withPlatformTx(async (tx) => {
    const [current] = await tx.query<TenantRow>(`SELECT ${COLUMNS} FROM tenant WHERE key = $1 FOR UPDATE`, [key]);
    if (!current) throw new TenantStateError(key, undefined, to);
    if (current.status === to) return current;
    if (!canTransition(current.status, to)) throw new TenantStateError(key, current.status, to);
    const [updated] = await tx.query<TenantRow>(
      `UPDATE tenant SET status = $2, updated_at = now() WHERE key = $1 RETURNING ${COLUMNS}`,
      [key, to]
    );
    return updated;
  });
  tenantDirectory.invalidate(key);
  return toRecord(row);
}

// ---------------------------------------------------------------------------------------------
// Request-path lookups

/**
 * Cached registry reads for request handling. A status change made on another instance (a suspension,
 * say) takes effect here within `ttlMs`; changes made through this process take effect at once.
 */
export class TenantDirectory {
  private readonly entries = new Map<string, { value: TenantRecord | undefined; expires: number }>();

  constructor(
    private readonly ttlMs = 10_000,
    private readonly load: (key: string) => Promise<TenantRecord | undefined> = findTenant,
    private readonly now: () => number = Date.now
  ) {}

  async get(key: string): Promise<TenantRecord | undefined> {
    const hit = this.entries.get(key);
    if (hit && hit.expires > this.now()) return hit.value;
    const value = await this.load(key);
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
    return value;
  }

  invalidate(key?: string): void {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }
}

export const tenantDirectory = new TenantDirectory();
