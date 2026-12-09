/**
 * Capabilities inside a tenant (ADR-011, modular strategy §3.6, S11).
 *
 * Each tenant has one PostgreSQL schema and one DB role per capability, next to its core schema:
 *
 *   t_<key>             core: IAM, command log, outbox, business date (the tenant role)
 *   t_<key>__kernel     the financial kernel (ledger, accounts, parties)
 *   t_<key>__lending    one per business capability
 *   ...
 *
 * PostgreSQL schemas do not nest, so "a sub-schema of t_<key>" is a sibling with a `__` separator;
 * tenant keys may not contain `__` (BR-PLT-01, tenant-key.ts), so the names cannot collide.
 *
 * A capability's role (`<DB_ROLE_PREFIX>t_<key>__<cap>`) can use its own schema and the kernel's,
 * nothing else: not the core schema, not another capability's, not another tenant's. Command
 * handlers run under it (`withCapability`, ../tx/tx.ts). The kernel role holds the kernel privileges
 * and every capability role inherits them, so a kernel migration that narrows a privilege (revokes
 * UPDATE on the journal, say) narrows it for all capabilities at once.
 */

import config from '../../config/index.js';
import { schemaForTenant } from './tenant-key.js';

/** The kernel first: capability migrations may reference kernel tables. */
export const CAPABILITIES = ['kernel', 'lending', 'deposits', 'payments', 'cash', 'risk', 'finops', 'insight'] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** The business capabilities (L3); `kernel` is the shared layer below them. */
export const BUSINESS_CAPABILITIES = CAPABILITIES.filter((c): c is Exclude<Capability, 'kernel'> => c !== 'kernel');

export const CAPABILITY_SEPARATOR = '__';

export function isCapability(value: unknown): value is Capability {
  return typeof value === 'string' && (CAPABILITIES as readonly string[]).includes(value);
}

export function assertCapability(value: string): asserts value is Capability {
  if (!isCapability(value)) throw new RangeError(`Unknown capability "${value}": expected one of ${CAPABILITIES.join(', ')}`);
}

export function schemaForCapability(tenantKey: string, capability: Capability): string {
  assertCapability(capability);
  return schemaForTenant(tenantKey) + CAPABILITY_SEPARATOR + capability;
}

export function roleForCapability(tenantKey: string, capability: Capability): string {
  return config.database.rolePrefix + schemaForCapability(tenantKey, capability);
}

/** True for a capability schema name (`t_<key>__<cap>`), so schema scans can tell it from a tenant's core schema. */
export function isCapabilitySchema(schema: string): boolean {
  const at = schema.lastIndexOf(CAPABILITY_SEPARATOR);
  return at > 0 && isCapability(schema.slice(at + CAPABILITY_SEPARATOR.length));
}
