/**
 * Permission checks (FR-PLT-04, security-tenancy §2). Codes are Fineract's `ACTION_ENTITY`; as in
 * Fineract, ALL_FUNCTIONS grants every code and ALL_FUNCTIONS_READ every `READ_*` code.
 */

import { withTenantTx } from '../tx/index.js';

export const ALL_FUNCTIONS = 'ALL_FUNCTIONS';
export const ALL_FUNCTIONS_READ = 'ALL_FUNCTIONS_READ';

export function hasPermission(granted: readonly string[], code: string): boolean {
  return granted.includes(code) || granted.includes(ALL_FUNCTIONS) || (code.startsWith('READ_') && granted.includes(ALL_FUNCTIONS_READ));
}

export interface RoleSummary {
  readonly id: number;
  readonly name: string;
  readonly description: string | null;
}

export interface Grants {
  readonly roles: readonly RoleSummary[];
  readonly permissions: readonly string[];
}

const TTL_MS = 30_000;
const cache = new Map<string, { value: Grants; expires: number }>();

/**
 * The enabled roles a principal holds in a tenant and the permissions they carry. Cached briefly, so a
 * role change takes effect within 30 seconds.
 */
export async function grantsOf(tenantKey: string, principalType: 'SERVICE' | 'USER', principalId: string): Promise<Grants> {
  const key = `${tenantKey}\0${principalType}\0${principalId}`;
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const rows = await withTenantTx(tenantKey, (tx) =>
    tx.query<{ id: string; name: string; description: string | null; permissions: string[] }>(
      `SELECT r.id, r.name, r.description,
              array_remove(array_agg(rp.permission_code ORDER BY rp.permission_code), NULL) AS permissions
         FROM principal_role pr
         JOIN role r ON r.id = pr.role_id AND NOT r.disabled
         LEFT JOIN role_permission rp ON rp.role_id = r.id
        WHERE pr.principal_type = $1 AND pr.principal_id = $2
        GROUP BY r.id
        ORDER BY r.id`,
      [principalType, principalId]
    )
  );
  const value: Grants = Object.freeze({
    roles: Object.freeze(rows.map((r) => Object.freeze({ id: Number(r.id), name: r.name, description: r.description }))),
    permissions: Object.freeze([...new Set(rows.flatMap((r) => r.permissions))].sort())
  });
  if (cache.size > 10_000) cache.clear();
  cache.set(key, { value, expires: Date.now() + TTL_MS });
  return value;
}

export function invalidateGrants(): void {
  cache.clear();
}
