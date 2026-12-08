# Database migrations

Fineract-Mod changes its schema only through these files (G1, [ADR-002](../../docs/blueprint/04-target-architecture/adr/ADR-002-postgres-decimal-orm.md)). `Model.sync()` is banned by lint.

| Folder | Runs against | `search_path` |
|---|---|---|
| `platform/` | the `platform` schema | `platform` |
| `tenant/` | every tenant schema `t_<key>` | `t_<key>, platform` |

Write tenant migrations without a schema prefix; the runner sets the path.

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
- Tenant keys must match `^[a-z][a-z0-9_]{2,30}$` (BR-PLT-01) and are checked before anything runs.
- History lives in `<schema>.schema_migrations`, mirrored in `platform.schema_migration_status`.

## Commands

```bash
npm run migrate                           # platform, then every existing t_* schema
npm run migrate -- --tenants alpha,beta   # platform, then these tenants (schemas created if missing)
npm run migrate -- status
npm run migrate -- down --schema t_alpha  # development only
node dist/platform/db/cli.js              # production (compiled)
```
