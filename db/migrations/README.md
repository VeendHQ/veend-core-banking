# Database migrations

Fineract-Mod changes its schema only through these files (G1, [ADR-002](../../docs/blueprint/04-target-architecture/adr/ADR-002-postgres-decimal-orm.md)). `Model.sync()` is banned by lint.

| Folder | Runs against | `search_path` |
|---|---|---|
| `platform/` | the `platform` schema | `platform` |
| `tenant/` | every tenant schema `t_<key>` | `t_<key>, platform` |
| `capability/kernel/` | every tenant's kernel schema `t_<key>__kernel` | `t_<key>__kernel` |
| `capability/<id>/` | every tenant's capability schema `t_<key>__<id>` (`lending`, `deposits`, `payments`, `cash`, `risk`, `finops`, `insight`) | `t_<key>__<id>, t_<key>__kernel` |

Write tenant and capability migrations without a schema prefix; the runner sets the path. A tenant run migrates the core schema, then each capability schema, kernel first, under one lock. Capability folders are optional: the schema and its role exist whether or not the folder does.

A capability's tables go in its own folder, never in `tenant/` (ADR-011, S11). A capability migration cannot see the core schema or another capability's schema, and neither can the capability's role at run time.

## File format

`NNNN_description.sql` (four-digit sequence, lower-case words):

```sql
-- migrate:up
CREATE TABLE example (id BIGSERIAL PRIMARY KEY);

-- migrate:down
DROP TABLE example;
```

The down section is optional and used in development only: production is forward-only.

## Rules the runner enforces

- Each migration and its bookkeeping rows commit in one transaction. A failed migration leaves nothing behind, and the next run resumes from it.
- An applied migration is immutable. Its up section is checksummed; editing it, or deleting its file, stops the run. Fix forward with a new file.
- One runner per schema at a time (advisory lock), so pods starting together are safe.
- Tenant keys must match `^[a-z][a-z0-9_]{2,30}$` and must not contain `__` (BR-PLT-01). They are checked before anything runs.
- History lives in `<schema>.schema_migrations`, mirrored in `platform.schema_migration_status`.
- Every tenant run also makes sure the tenant's DB role exists (`<DB_ROLE_PREFIX>t_<key>`, ADR-003). The first run grants it DML on the schema's tables and sequences and sets default privileges, so tables you add later are granted automatically. The role never sees `schema_migrations` and cannot change DDL.

## Narrowing the tenant role in a tenant migration

The runner sets `fineract_mod.tenant_role` for each tenant migration. Use it to make a table append-only, or read-only, for application code:

```sql
-- migrate:up
CREATE TABLE command_log (id BIGSERIAL PRIMARY KEY /* ... */);
DO $$ BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE ON command_log FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;
```

Grants are never re-applied after the first run, so the revoke stays.

## Capability roles

Each capability schema has a role `<DB_ROLE_PREFIX>t_<key>__<id>`. Command handlers run under it, so they can use only their own schema and the kernel's. The runner sets `fineract_mod.capability_role` for capability migrations. Business capabilities inherit the kernel role, so a revoke in a kernel migration applies to all of them:

```sql
-- db/migrations/capability/kernel/0001_journal.sql
-- migrate:up
CREATE TABLE journal_entry (id BIGSERIAL PRIMARY KEY /* ... */);
DO $$ BEGIN
  EXECUTE format('REVOKE UPDATE, DELETE ON journal_entry FROM %I', current_setting('fineract_mod.capability_role'));
END $$;
```

## Commands

```bash
npm run migrate                           # platform, then every existing t_* schema
npm run migrate -- --tenants alpha,beta   # platform, then these tenants (schemas created if missing)
npm run migrate -- status
npm run migrate -- down --schema t_alpha  # development only (also t_alpha__lending etc.)
node dist/platform/db/cli.js              # production (compiled)
```

Tenants are provisioned, not just migrated: `npm run tenant -- provision --key alpha --name "Alpha"` registers the tenant in `platform.tenant`, runs the migrations and marks it ACTIVE (see `src/platform/tenancy/cli.ts`). `npm run migrate -- --tenants` only builds schemas, which the API will not serve until they are registered.
