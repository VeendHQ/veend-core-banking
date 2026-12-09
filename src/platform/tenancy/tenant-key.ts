/**
 * Tenant key, schema and role naming (BR-PLT-01, ADR-003). The tenant registry and provisioner (S6)
 * build on these; nothing else should construct a tenant schema or role name.
 */

import config from '../../config/index.js';

/**
 * BR-PLT-01: tenant keys are lower-case identifiers; the schema is `t_<key>` and never changes. A key
 * may not contain `__`, which separates a tenant's capability schemas (`t_<key>__lending`, S11).
 */
export const TENANT_KEY_PATTERN = /^(?!.*__)[a-z][a-z0-9_]{2,30}$/;
export const TENANT_SCHEMA_PREFIX = 't_';
export const PLATFORM_SCHEMA = 'platform';

export function isValidTenantKey(key: string): boolean {
  return TENANT_KEY_PATTERN.test(key);
}

export function assertTenantKey(key: string): void {
  if (!isValidTenantKey(key)) {
    throw new RangeError(`Invalid tenant key "${key}": must match ${TENANT_KEY_PATTERN.source}`);
  }
}

export function schemaForTenant(key: string): string {
  assertTenantKey(key);
  return TENANT_SCHEMA_PREFIX + key;
}

/**
 * The tenant's DB role. Roles are cluster-wide while schemas are per database, so the name carries a
 * deployment prefix (DB_ROLE_PREFIX) to keep two databases on one cluster from sharing a role.
 */
export function roleForTenant(key: string): string {
  return config.database.rolePrefix + schemaForTenant(key);
}
