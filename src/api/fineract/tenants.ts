/**
 * `/tenants` [Extension] (platform-core §6, security-tenancy §4 "Provisioning"; api-design §3).
 *
 *   POST /tenants                                      provision (idempotent)  {key, name, type?, timezone?, baseCurrency?, coaTemplate?, sandbox?}
 *   GET  /tenants, GET /tenants/{key}                  registry reads
 *   POST /tenants/{key}?command=suspend|activate|close lifecycle
 *   POST /tenants/{key}/businessdate                 move a tenant's business date beyond tomorrow (S10)
 *
 * Platform administrators only: a platform client holding the PLATFORM_ADMIN scope (S7). Fineract
 * provisions tenants at database level and has no such resource.
 */

import type { Request, Response } from 'express';
import {
  TenantConflictError,
  TenantInputError,
  provisionTenant,
  tenantInputProblems,
  type ProvisionResult,
  type TenantInputProblem
} from '../../platform/tenancy/provisioner.js';
import {
  TENANT_TYPES,
  TenantStateError,
  findTenant,
  listTenants,
  setTenantStatus,
  type TenantRecord,
  type TenantStatus
} from '../../platform/tenancy/registry.js';
import type { RouteSpec } from './access.js';
import { businessDateInput } from './businessdate.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { sendCommandOutcome } from './commands.js';
import '../../platform/business-date/register.js';
import { platformOverridePrincipal } from '../../platform/business-date/command.js';
import { commandBus } from '../../platform/commands/bus.js';
import {
  dataIntegrityError,
  domainRuleViolation,
  notFound,
  parameterError,
  parameterErrorWithValue,
  validationErrors
} from './errors.js';
import { commandProcessingResult, enumOption, fineractDate, type EnumOption } from './serializers.js';

const RESOURCE = 'tenant';

// ---------------------------------------------------------------------------------------------
// Representation

const STATUS_IDS: Record<TenantStatus, number> = { PROVISIONING: 100, ACTIVE: 300, SUSPENDED: 400, CLOSED: 600 };
const TYPE_IDS: Record<(typeof TENANT_TYPES)[number], number> = { LENDER: 1, TREASURY: 2, BANK: 3 };

const title = (s: string) => s.charAt(0) + s.slice(1).toLowerCase();

export function statusOption(status: TenantStatus): EnumOption {
  return enumOption(STATUS_IDS[status], `tenantStatusType.${status.toLowerCase()}`, title(status));
}

export function typeOption(type: TenantRecord['type']): EnumOption {
  return enumOption(TYPE_IDS[type], `tenantType.${type.toLowerCase()}`, title(type));
}

export function tenantData(t: TenantRecord): Record<string, unknown> {
  return {
    key: t.key,
    name: t.name,
    type: typeOption(t.type),
    status: statusOption(t.status),
    timezone: t.timezone,
    baseCurrency: t.baseCurrency,
    ...(t.sandboxOf ? { sandboxOf: t.sandboxOf } : {}),
    ...(typeof t.config.coaTemplate === 'string' ? { coaTemplate: t.config.coaTemplate } : {}),
    createdDate: fineractDate(t.createdAt)
  };
}

function toParameterError(problem: TenantInputProblem) {
  const code = `validation.msg.${RESOURCE}.${problem.parameter}.${problem.code}`;
  return problem.value === undefined || problem.value === null
    ? parameterError(code, problem.message, problem.parameter, ...(problem.args ?? []))
    : parameterErrorWithValue(code, problem.message, problem.parameter, String(problem.value), ...(problem.args ?? []));
}

/** Platform errors as Fineract errors; anything else goes to the shared handler unchanged. */
function toApiError(err: unknown): unknown {
  if (err instanceof TenantInputError) return validationErrors(err.problems.map(toParameterError));
  if (err instanceof TenantConflictError) {
    return dataIntegrityError(
      'error.msg.tenant.duplicate.key',
      `Tenant with key \`${err.key}\` already exists with a different ${err.fields.join(', ')}.`,
      'key',
      err.key
    );
  }
  if (err instanceof TenantStateError) {
    if (!err.from) return notFound('error.msg.tenant.key.invalid', `Tenant with key ${err.key} does not exist`, err.key);
    return domainRuleViolation(
      `error.msg.tenant.${err.from.toLowerCase()}.cannot.be.${err.to.toLowerCase()}`,
      `Tenant ${err.key} is ${err.from.toLowerCase()} and cannot become ${err.to.toLowerCase()}.`,
      err.key
    );
  }
  return err;
}

function provisionResponse(key: string, result: ProvisionResult) {
  const created = result.created || result.sandbox?.created === true;
  return commandProcessingResult({
    resourceIdentifier: key,
    changes: created
      ? {
          ...tenantData(result.tenant),
          ...(result.sandbox ? { sandboxKey: result.sandbox.tenant.key } : {})
        }
      : undefined
  });
}

const COMMANDS: Record<string, TenantStatus> = { activate: 'ACTIVE', suspend: 'SUSPENDED', close: 'CLOSED' };

// ---------------------------------------------------------------------------------------------
// Routes

/** Platform errors as Fineract errors; anything else goes to the shared handler unchanged. */
const handle =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      throw toApiError(err);
    }
  };

export const TENANT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'post',
    path: '/',
    access: 'platformAdmin',
    handler: handle(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const problems = tenantInputProblems(body);
      if (problems.length) throw new TenantInputError(problems);
      const result = await provisionTenant({
        key: body.key as string,
        name: body.name as string,
        type: body.type as TenantRecord['type'] | undefined,
        timezone: body.timezone as string | undefined,
        baseCurrency: body.baseCurrency as string | undefined,
        coaTemplate: body.coaTemplate as string | undefined,
        sandbox: body.sandbox as boolean | undefined
      });
      res.json(provisionResponse(result.tenant.key, result));
    })
  },
  {
    method: 'get',
    path: '/',
    access: 'platformAdmin',
    handler: handle(async (_req, res) => {
      res.json((await listTenants()).map(tenantData));
    })
  },
  {
    method: 'get',
    path: '/:key',
    access: 'platformAdmin',
    handler: handle(async (req, res) => {
      const tenant = await findTenant(req.params.key);
      if (!tenant) throw new TenantStateError(req.params.key, undefined, 'ACTIVE');
      res.json(tenantData(tenant));
    })
  },
  {
    method: 'post',
    path: '/:key',
    access: 'platformAdmin',
    handler: handle(async (req, res) => {
      const command = req.query.command;
      const to = typeof command === 'string' ? COMMANDS[command] : undefined;
      if (!to) {
        throw validationErrors([
          parameterErrorWithValue(
            'validation.msg.tenant.command.is.not.one.of.expected.enumerations',
            `The parameter \`command\` must be one of [ ${Object.keys(COMMANDS).join(', ')} ] .`,
            'command',
            typeof command === 'string' ? command : null,
            Object.keys(COMMANDS)
          )
        ]);
      }
      const before = await findTenant(req.params.key);
      // Only the provisioner finishes provisioning; an admin cannot activate a half-built tenant.
      if (before?.status === 'PROVISIONING') throw new TenantStateError(before.key, before.status, to);
      const tenant = await setTenantStatus(req.params.key, to);
      res.json(
        commandProcessingResult({
          resourceIdentifier: tenant.key,
          changes: before?.status !== tenant.status ? { status: statusOption(tenant.status) } : undefined
        })
      );
    })
  },
  {
    // The platform administrator's override of the one-day limit on business-date moves (decided
    // 2026-12-09). Same body and command as POST /businessdate; command_log records the administrator.
    method: 'post',
    path: '/:key/businessdate',
    access: 'platformAdmin',
    handler: handle(async (req, res) => {
      const tenant = await findTenant(req.params.key);
      if (!tenant || (tenant.status !== 'ACTIVE' && tenant.status !== 'SUSPENDED')) {
        throw new TenantStateError(req.params.key, tenant?.status, 'ACTIVE');
      }
      const outcome = await commandBus.execute('UPDATE_BUSINESS_DATE', businessDateInput(req), {
        principal: platformOverridePrincipal(req.principal!, tenant.key),
        idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER)
      });
      sendCommandOutcome(res, outcome);
    })
  }
];
