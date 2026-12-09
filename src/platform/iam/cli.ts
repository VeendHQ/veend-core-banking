/**
 * Service-client CLI (platform operators). The secret is printed once and never stored in clear.
 *
 *   npm run client -- create --id veend-lending --name "veend-tenant" --tenant alpha --roles SERVICE_LENDING
 *                            [--basic-username veend --ip 10.0.0.0/8,192.168.1.10/32]
 *   npm run client -- create --id ops-admin --name "Platform operations" --scopes PLATFORM_ADMIN
 *   npm run client -- roles --id veend-lending --roles AUDITOR
 *   npm run client -- rotate --id veend-lending          new secret; the old one stays valid ...
 *   npm run client -- drop-previous --id veend-lending   ... until this
 *   npm run client -- deactivate|activate --id veend-lending
 *   npm run client -- list
 *
 * In production run the compiled file: node dist/platform/iam/cli.js
 */

import { parseArgs } from 'node:util';
import { closePools } from '../db/pg.js';
import { closeSequelize } from '../db/sequelize.js';
import { assignRoles, createClient, dropPreviousSecret, listClients, rotateSecret, setClientActive } from './clients.js';

const list = (value: string | undefined) => (value ? value.split(',').map((v) => v.trim()).filter(Boolean) : undefined);

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: 'string' },
      name: { type: 'string' },
      tenant: { type: 'string' },
      roles: { type: 'string' },
      scopes: { type: 'string' },
      'basic-username': { type: 'string' },
      ip: { type: 'string' }
    }
  });
  const command = positionals[0];
  const log = (msg: string): void => console.log(msg);
  const id = (): string => {
    if (!values.id) throw new Error(`${command} needs --id`);
    return values.id;
  };

  switch (command) {
    case 'create': {
      const { client, secret } = await createClient({
        clientId: id(),
        name: values.name ?? '',
        tenantKey: values.tenant,
        roles: list(values.roles),
        scopes: list(values.scopes),
        basicUsername: values['basic-username'],
        ipAllowlist: list(values.ip)
      });
      log(`created ${client.clientId} (${client.tenantKey ? `tenant ${client.tenantKey}` : 'platform'})`);
      log(`secret: ${secret}`);
      log('Store the secret now: it is not kept and cannot be shown again.');
      return;
    }
    case 'roles':
      await assignRoles(id(), list(values.roles) ?? []);
      log(`${id()}: roles assigned`);
      return;
    case 'rotate': {
      const secret = await rotateSecret(id());
      log(`new secret: ${secret}`);
      log('The previous secret stays valid until: npm run client -- drop-previous --id ' + id());
      return;
    }
    case 'drop-previous':
      await dropPreviousSecret(id());
      log(`${id()}: only the newest secret is valid now`);
      return;
    case 'activate':
    case 'deactivate':
      await setClientActive(id(), command === 'activate');
      log(`${id()}: ${command}d`);
      return;
    case 'list':
      for (const c of await listClients()) {
        log(
          [c.clientId, c.active ? 'active' : 'inactive', c.tenantKey ?? 'platform', c.scopes.join(' ') || '-', c.legacyBasicUsername ?? '-', (c.ipAllowlist ?? []).join(',') || '-', c.name].join('\t')
        );
      }
      return;
    default:
      throw new Error(`Unknown command "${command ?? ''}". Use create, roles, rotate, drop-previous, activate, deactivate or list`);
  }
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeSequelize();
    await closePools();
  });
