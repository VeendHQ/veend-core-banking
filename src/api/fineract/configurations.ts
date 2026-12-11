/**
 * `/configurations` (Fineract [V] `GlobalConfigurationApiResource`; 05-modules/platform-core.md FR-PLT-09):
 * the tenant's named settings, the subset this service uses (tenant migration 0013).
 *
 *   GET /configurations                     `{ globalConfiguration: [...] }`
 *   GET /configurations/{configId}
 *   GET /configurations/name/{name}         [A version] (Fineract 1.9 has it; older releases may not)
 *   PUT /configurations/{configId}          `{ enabled?, value?, dateValue?, stringValue? }` (UPDATE_CONFIGURATION)
 *
 * Settings so far: `max-backdate-days` [Extension] (BR-LN-04): a loan disbursement dated more than `value`
 * days before the business date waits for a checker; seeded enabled with 3. Reads need READ_CONFIGURATION.
 */

import type { Request } from 'express';
import { findConfiguration, listConfigurations, type Configuration } from '../../platform/configuration/index.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { notFound } from './errors.js';
import { commandInput, idParam, tenantKeyOf } from './inputs.js';
import { fineractDate, type FineractDate } from './serializers.js';

export interface GlobalConfigurationPropertyData {
  id: number;
  name: string;
  enabled: boolean;
  value?: number;
  dateValue?: FineractDate;
  stringValue?: string;
  description: string;
  trapDoor: boolean;
}

export function configurationData(c: Configuration): GlobalConfigurationPropertyData {
  return {
    id: c.id,
    name: c.name,
    enabled: c.enabled,
    ...(c.value !== undefined ? { value: c.value } : {}),
    ...(c.dateValue !== undefined ? { dateValue: fineractDate(c.dateValue)! } : {}),
    ...(c.stringValue !== undefined ? { stringValue: c.stringValue } : {}),
    description: c.description,
    trapDoor: c.trapDoor
  };
}

const configurationNotFound = (id: string | number) => notFound('error.msg.configuration.id.invalid', `Configuration with identifier ${id} does not exist`, id);
const configId = (req: Request) => idParam(req, 'configId', configurationNotFound);

async function one(req: Request, by: { id: number } | { name: string }): Promise<GlobalConfigurationPropertyData> {
  const found = await withTenantTx(tenantKeyOf(req), (tx) => findConfiguration(tx, by));
  if (!found) throw 'id' in by ? configurationNotFound(by.id) : notFound('error.msg.configuration.name.invalid', `Configuration with name ${by.name} does not exist`, by.name);
  return configurationData(found);
}

export const CONFIGURATION_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_CONFIGURATION' },
    handler: async (req, res) => {
      const list = await withTenantTx(tenantKeyOf(req), listConfigurations);
      res.json({ globalConfiguration: list.map(configurationData) });
    }
  },
  {
    method: 'get',
    path: '/name/:name',
    access: { permission: 'READ_CONFIGURATION' },
    handler: async (req, res) => {
      res.json(await one(req, { name: req.params.name }));
    }
  },
  {
    method: 'get',
    path: '/:configId',
    access: { permission: 'READ_CONFIGURATION' },
    handler: async (req, res) => {
      res.json(await one(req, { id: configId(req) }));
    }
  },
  commandRoute({
    method: 'put',
    path: '/:configId',
    command: 'UPDATE_CONFIGURATION',
    input: (req) => commandInput(req, { supported: ['enabled', 'value', 'dateValue', 'stringValue'], dates: ['dateValue'], extra: { configId: configId(req) } })
  })
];
