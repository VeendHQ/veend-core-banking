/**
 * Tenant DB roles (ADR-003, security-tenancy §4 "Isolation").
 *
 * Every tenant schema `t_<key>` has a role `<DB_ROLE_PREFIX>t_<key>` that tenant transactions switch to
 * (`SET LOCAL ROLE`, ./../tx/tx.ts). The role:
 * - cannot log in, create databases or roles, or bypass row-level security;
 * - has USAGE on its own schema and SELECT/INSERT/UPDATE/DELETE on its tables and sequences only, so a
 *   query on another tenant's schema, or on the platform schema, fails with "permission denied";
 * - owns nothing: the migration role owns the schema and its tables, so tenant code cannot change DDL
 *   (stricter than "each tenant role owning its schema" in security-tenancy §4; ADR-003 amendment
 *   2026-12-09);
 * - cannot read or change the schema's migration history.
 *
 * Each tenant also has one role per capability (S11, ADR-011; ensureCapabilityRole below and
 * ./capabilities.ts): it can use its own capability schema and the kernel's, and nothing else.
 *
 * The migrator calls these on every tenant run, so a schema created before S6, or a role dropped by
 * hand, is set up by the next `npm run migrate`. All statements are idempotent.
 *
 * Limit: PostgreSQL checks `SET ROLE` against the session user (the app's login), so SQL running inside a
 * tenant transaction could switch to another role. The role switch stops mistakes (a wrong schema name,
 * a missing filter), not hostile SQL; TxHandle refuses role changes (../tx/tx.ts) and all SQL takes
 * values as bind parameters only.
 */

import type pg from 'pg';
import { quoteIdent } from '../db/pg.js';
import { roleForCapability, schemaForCapability, type Capability } from './capabilities.js';
import { roleForTenant, schemaForTenant } from './tenant-key.js';

const DUPLICATE_OBJECT = '42710';
const UNIQUE_VIOLATION = '23505';

/** Membership needed by the connecting (migration and app) role to `SET ROLE` to the tenant role. */
async function grantMembershipToCurrentUser(client: pg.PoolClient, role: string): Promise<void> {
  const { rows } = await client.query<{ superuser: boolean; version: number }>(
    `SELECT rolsuper AS superuser, current_setting('server_version_num')::int AS version
       FROM pg_roles WHERE rolname = current_user`
  );
  const me = rows[0];
  if (!me || me.superuser) return;
  // PostgreSQL 16 split membership into INHERIT and SET (and a role's creator is a member with ADMIN
  // only); the app needs SET, nothing more.
  const pg16 = me.version >= 160000;
  const { rows: can } = await client.query<{ ok: boolean }>(
    `SELECT pg_has_role(current_user, $1, '${pg16 ? 'SET' : 'MEMBER'}') AS ok`,
    [role]
  );
  if (can[0]?.ok) return;
  await client.query(`GRANT ${quoteIdent(role)} TO CURRENT_USER${pg16 ? ' WITH INHERIT FALSE, SET TRUE' : ''}`);
}

async function createRole(client: pg.PoolClient, role: string, inherit: boolean): Promise<void> {
  const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (rowCount) return;
  try {
    await client.query(
      `CREATE ROLE ${quoteIdent(role)} NOLOGIN ${inherit ? 'INHERIT' : 'NOINHERIT'} NOCREATEDB NOCREATEROLE NOBYPASSRLS`
    );
  } catch (err) {
    // Another database on the cluster, or a concurrent run, created it first.
    const code = (err as { code?: string }).code;
    if (code !== DUPLICATE_OBJECT && code !== UNIQUE_VIOLATION) throw err;
  }
}

/**
 * Create the tenant role if missing and let the current user switch to it. Call before the tenant's
 * migrations run, inside the migrator's per-schema lock.
 */
export async function ensureTenantRole(client: pg.PoolClient, tenantKey: string): Promise<string> {
  const role = roleForTenant(tenantKey);
  await createRole(client, role, false);
  await grantMembershipToCurrentUser(client, role);
  return role;
}

/**
 * Grant `role` DML on `schemaName` the first time only (see prepareTenantPrivileges), and keep the
 * schema's migration history out of its reach.
 */
async function prepareSchemaPrivileges(client: pg.PoolClient, schemaName: string, roleName: string): Promise<void> {
  const role = quoteIdent(roleName);
  const schema = quoteIdent(schemaName);
  await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);

  const { rowCount } = await client.query(
    `SELECT 1
       FROM pg_default_acl d
       JOIN pg_namespace n ON n.oid = d.defaclnamespace
      WHERE n.nspname = $1
        AND d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND d.defaclobjtype = 'r'
        AND EXISTS (SELECT 1 FROM aclexplode(d.defaclacl) a WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $2))`,
    [schemaName, roleName]
  );
  if (!rowCount) {
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${role}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${role}`);
  }
  await client.query(`REVOKE ALL ON TABLE ${schema}.schema_migrations FROM ${role}`);
}

/**
 * The tenant role's privileges. Call after the schema and its `schema_migrations` exist and before the
 * migrations run.
 *
 * The first time (no default privileges for the role yet in this schema) it grants on every table and
 * sequence already there, which adopts a schema created before S6, and sets default privileges so the
 * tables later migrations create are granted automatically. It never re-grants afterwards, so a
 * migration that narrows a privilege (`REVOKE UPDATE, DELETE ON ledger FROM ...`, using
 * `current_setting('fineract_mod.tenant_role')`) keeps that narrowing. The migration history is always
 * out of the role's reach.
 */
export async function prepareTenantPrivileges(client: pg.PoolClient, tenantKey: string): Promise<void> {
  await prepareSchemaPrivileges(client, schemaForTenant(tenantKey), roleForTenant(tenantKey));
}

/**
 * A capability's role and privileges (S11, ./capabilities.ts). Call after the capability schema and its
 * `schema_migrations` exist, and after the kernel's (the kernel comes first in CAPABILITIES).
 *
 * - The role is created with INHERIT, so business capabilities inherit what the kernel role holds;
 *   the current user gets SET on it (not INHERIT), as for the tenant role.
 * - The role gets USAGE and first-time DML on its own schema, like the tenant role on the core schema.
 * - A business capability's role is made a member of the kernel role (INHERIT, no SET), which is how
 *   it reaches the kernel schema. It gets nothing on the core schema or on other capabilities.
 */
export async function ensureCapabilityRole(client: pg.PoolClient, tenantKey: string, capability: Capability): Promise<string> {
  const role = roleForCapability(tenantKey, capability);
  await createRole(client, role, true);
  await grantMembershipToCurrentUser(client, role);
  await prepareSchemaPrivileges(client, schemaForCapability(tenantKey, capability), role);
  if (capability !== 'kernel') {
    const kernel = roleForCapability(tenantKey, 'kernel');
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_has_role($1, $2, 'USAGE') AS ok", [role, kernel]);
    if (!rows[0]?.ok) {
      const pg16 = await serverVersion(client) >= 160000;
      await client.query(`GRANT ${quoteIdent(kernel)} TO ${quoteIdent(role)}${pg16 ? ' WITH INHERIT TRUE, SET FALSE' : ''}`);
    }
  }
  return role;
}

async function serverVersion(client: pg.PoolClient): Promise<number> {
  const { rows } = await client.query<{ version: number }>("SELECT current_setting('server_version_num')::int AS version");
  return rows[0]?.version ?? 0;
}
