/**
 * Tenant CLI (platform operators; the HTTP equivalent is `/tenants` [Extension]).
 *
 *   npm run tenant -- provision --key alpha --name "Alpha Lender" [--type LENDER|TREASURY|BANK]
 *                               [--timezone Africa/Lagos] [--currency NGN] [--coa-template name] [--sandbox]
 *   npm run tenant -- list
 *   npm run tenant -- suspend|activate|close --key alpha
 *
 * `provision` runs the platform migrations first, so it works on an empty database. It is idempotent.
 * In production run the compiled file: node dist/platform/tenancy/cli.js
 */

import { parseArgs } from 'node:util';
import { migratePlatform } from '../db/migrator.js';
import { closePools } from '../db/pg.js';
import { closeSequelize } from '../db/sequelize.js';
import { TenantInputError, provisionTenant } from './provisioner.js';
import { listTenants, setTenantStatus, type TenantStatus, type TenantType } from './registry.js';

const STATUS_COMMANDS: Record<string, TenantStatus> = { activate: 'ACTIVE', suspend: 'SUSPENDED', close: 'CLOSED' };

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      key: { type: 'string' },
      name: { type: 'string' },
      type: { type: 'string' },
      timezone: { type: 'string' },
      currency: { type: 'string' },
      'coa-template': { type: 'string' },
      sandbox: { type: 'boolean' }
    }
  });
  const command = positionals[0];
  const log = (msg: string): void => console.log(msg);

  if (command === 'provision') {
    await migratePlatform({ log });
    const result = await provisionTenant(
      {
        key: values.key ?? '',
        name: values.name ?? '',
        type: values.type as TenantType | undefined,
        timezone: values.timezone,
        baseCurrency: values.currency,
        coaTemplate: values['coa-template'],
        sandbox: values.sandbox
      },
      { log }
    );
    for (const r of [result, result.sandbox].filter((r) => r !== undefined)) {
      log(`${r.tenant.key}: ${r.created ? 'provisioned' : 'already provisioned'} (${r.tenant.status}, schema ${r.tenant.schema})`);
    }
    return;
  }
  if (command === 'list') {
    for (const t of await listTenants()) {
      log(`${t.key}\t${t.status}\t${t.type}\t${t.timezone}\t${t.baseCurrency}${t.sandboxOf ? `\tsandbox of ${t.sandboxOf}` : ''}\t${t.name}`);
    }
    return;
  }
  if (command && STATUS_COMMANDS[command]) {
    if (!values.key) throw new Error(`${command} needs --key`);
    const t = await setTenantStatus(values.key, STATUS_COMMANDS[command]);
    log(`${t.key}: ${t.status}`);
    return;
  }
  throw new Error(`Unknown command "${command ?? ''}". Use provision, list, suspend, activate or close`);
}

main()
  .catch((err: unknown) => {
    if (err instanceof TenantInputError) err.problems.forEach((p) => console.error(`${p.parameter}: ${p.message}`));
    else console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeSequelize();
    await closePools();
  });
