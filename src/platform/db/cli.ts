/**
 * Migration CLI.
 *
 *   npm run migrate                         platform, then every existing tenant schema
 *   npm run migrate -- --tenants a,b,c      platform, then the named tenants (schemas created if missing)
 *   npm run migrate -- status [--tenants a] executed and pending per schema
 *   npm run migrate -- down --schema t_a [--step 1]   development only
 *
 * In production run the compiled file: node dist/platform/db/cli.js
 */

import { parseArgs } from 'node:util';
import { closePools } from './pg.js';
import {
  PLATFORM_SCHEMA,
  TENANT_SCHEMA_PREFIX,
  listTenantKeys,
  migrateAll,
  migrationStatus,
  rollback,
  tenantSchemaName
} from './migrator.js';

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tenants: { type: 'string' },
      schema: { type: 'string' },
      step: { type: 'string' },
      concurrency: { type: 'string' }
    }
  });
  const command = positionals[0] ?? 'up';
  const tenants = values.tenants
    ?.split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  const log = (msg: string): void => console.log(msg);

  switch (command) {
    case 'up': {
      const started = Date.now();
      const results = await migrateAll({
        tenants,
        concurrency: values.concurrency ? Number(values.concurrency) : undefined,
        log
      });
      const applied = results.reduce((n, r) => n + r.applied.length, 0);
      log(`Done: ${results.length} schema(s), ${applied} migration(s) applied in ${Date.now() - started} ms`);
      return;
    }
    case 'status': {
      const keys = tenants ?? (await listTenantKeys());
      const targets: Array<[string, 'platform' | 'tenant']> = [
        [PLATFORM_SCHEMA, 'platform'],
        ...keys.map((k) => [tenantSchemaName(k), 'tenant'] as [string, 'tenant'])
      ];
      for (const [schema, set] of targets) {
        const s = await migrationStatus(schema, set);
        log(`${schema}: ${s.executed.length} applied, ${s.pending.length} pending${s.pending.length ? ` (${s.pending.join(', ')})` : ''}`);
      }
      return;
    }
    case 'down': {
      if (!values.schema) throw new Error('down needs --schema <platform|t_key>');
      const set = values.schema === PLATFORM_SCHEMA ? 'platform' : 'tenant';
      if (set === 'tenant') tenantSchemaName(values.schema.slice(TENANT_SCHEMA_PREFIX.length));
      const reverted = await rollback(values.schema, set, { step: values.step ? Number(values.step) : 1 });
      log(reverted.length ? `${values.schema}: reverted ${reverted.join(', ')}` : `${values.schema}: nothing to revert`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Use up, status or down`);
  }
}

main()
  .then(() => closePools())
  .catch(async (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    await closePools();
    process.exitCode = 1;
  });
