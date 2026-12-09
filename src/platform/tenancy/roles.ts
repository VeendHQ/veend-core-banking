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

/**
 * Create the tenant role if missing and let the current user switch to it. Call before the tenant's
 * migrations run, inside the migrator's per-schema lock.
 */
export async function ensureTenantRole(client: pg.PoolClient, tenantKey: string): Promise<string> {
  const role = roleForTenant(tenantKey);
  const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  if (!rowCount) {
    try {
      await client.query(`CREATE ROLE ${quoteIdent(role)} NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    } catch (err) {
      // Another database on the cluster, or a concurrent run, created it first.
      const code = (err as { code?: string }).code;
      if (code !== DUPLICATE_OBJECT && code !== UNIQUE_VIOLATION) throw err;
    }
  }
  await grantMembershipToCurrentUser(client, role);
  return role;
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
  const roleName = roleForTenant(tenantKey);
  const schemaName = schemaForTenant(tenantKey);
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
