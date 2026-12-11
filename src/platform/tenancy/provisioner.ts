/**
 * TenantProvisioner (FR-PLT-01, platform-core §7, security-tenancy §4 "Provisioning").
 *
 * `provisionTenant(input)` makes a tenant ready to serve, and is idempotent:
 *   1. register it in `platform.tenant` as PROVISIONING (or find the existing row);
 *   2. create the schema `t_<key>` and the DB role, run the tenant migrations, grant the role its
 *      privileges (all by the migrator, ../db/migrator.ts);
 *   3. open a tenant transaction under the new role, which proves the role and its privileges work;
 *   4. run the tenant seeders, each in a tenant transaction;
 *   5. mark it ACTIVE.
 * A crash anywhere leaves the row in PROVISIONING; provisioning the same key again resumes from step 2.
 * Provisioning a key that exists with the same attributes returns it unchanged (`created: false`);
 * with different attributes it is refused (TenantConflictError).
 *
 * Built in: the baseline roles (S7, ../iam/baseline-roles.ts). Seeds owned by later slices
 * (chart-of-accounts template, the tenant admin user) register with `registerTenantSeeder`; every seeder
 * must be idempotent.
 */

import { migrateTenant, type MigrateOptions } from '../db/migrator.js';
import { seedBaselineRoles } from '../iam/baseline-roles.js';
import { knownCurrencyCodes } from '../money/index.js';
import { withTenantTx, type TxHandle } from '../tx/index.js';
import {
  TENANT_TYPES,
  TenantStateError,
  findTenant,
  insertTenant,
  setTenantStatus,
  type TenantRecord,
  type TenantType
} from './registry.js';
import { TENANT_KEY_PATTERN, isValidTenantKey } from './tenant-key.js';

export const SANDBOX_SUFFIX = '_sbx';
export const DEFAULT_TIMEZONE = 'Africa/Lagos';
export const DEFAULT_CURRENCY = 'NGN';
export const MAX_NAME_LENGTH = 100;
export const MAX_COA_TEMPLATE_LENGTH = 50;
/**
 * Chart-of-accounts templates (accounting FR-ACC-02), seeded by the kernel migration
 * (db/migrations/capability/kernel/0005): `veend-lending` (the default when none is named) or `none`, an
 * empty chart for a tenant migrated from Fineract, which brings its own accounts and ids.
 */
export const COA_TEMPLATES = ['veend-lending', 'none'] as const;

export interface ProvisionTenantInput {
  key: string;
  name: string;
  type?: TenantType;
  timezone?: string;
  baseCurrency?: string;
  /** Chart-of-accounts template (COA_TEMPLATES); `veend-lending` when left out. Kept in the tenant config. */
  coaTemplate?: string;
  /** Also provision the sandbox twin `<key>_sbx` (security-tenancy §4 "Non-production"). */
  sandbox?: boolean;
}

export interface ProvisionResult {
  tenant: TenantRecord;
  /** False when the tenant already existed with the same attributes (or another call created it). */
  created: boolean;
  sandbox?: ProvisionResult;
}

/** One problem with a provisioning request, named like Fineract's validation codes. */
export interface TenantInputProblem {
  parameter: 'key' | 'name' | 'type' | 'timezone' | 'baseCurrency' | 'coaTemplate' | 'sandbox';
  /** Fineract DataValidatorBuilder suffix (`cannot.be.blank`, ...); `invalid` where Fineract has none. */
  code: string;
  message: string;
  value?: unknown;
  args?: unknown[];
}

export class TenantInputError extends Error {
  readonly name = 'TenantInputError';
  constructor(readonly problems: TenantInputProblem[]) {
    super(problems.map((p) => p.message).join('; '));
  }
}

/** The key is taken by a tenant with different attributes. */
export class TenantConflictError extends Error {
  readonly name = 'TenantConflictError';
  constructor(
    readonly key: string,
    readonly fields: string[]
  ) {
    super(`Tenant "${key}" already exists with a different ${fields.join(', ')}`);
  }
}

export type TenantSeeder = (tx: TxHandle, tenant: TenantRecord) => Promise<void>;

/** Seeds every tenant gets, in order. Others register with registerTenantSeeder. */
const seeders: Array<{ name: string; seed: TenantSeeder }> = [{ name: 'iam-baseline-roles', seed: (tx) => seedBaselineRoles(tx) }];

/**
 * Add an idempotent seed step, run in a tenant transaction for every tenant provisioned (or resumed) from
 * now on. Returns a function that removes it again.
 */
export function registerTenantSeeder(name: string, seed: TenantSeeder): () => void {
  if (seeders.some((s) => s.name === name)) throw new Error(`Tenant seeder "${name}" is already registered`);
  const entry = { name, seed };
  seeders.push(entry);
  return () => {
    const i = seeders.indexOf(entry);
    if (i >= 0) seeders.splice(i, 1);
  };
}

export function isValidTimeZone(zone: string): boolean {
  // IANA names only ("Africa/Lagos", "UTC"): offsets like "+01:00" have no DST rules and PostgreSQL
  // reads POSIX offsets with the opposite sign.
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(zone) || /^[+-]?\d/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

interface NormalizedInput {
  key: string;
  name: string;
  type: TenantType;
  timezone: string;
  baseCurrency: string;
  coaTemplate?: string;
  sandbox: boolean;
}

/** Every problem with the request, in Fineract's terms (the API turns them into a 400). */
export function tenantInputProblems(input: Partial<Record<keyof ProvisionTenantInput, unknown>>): TenantInputProblem[] {
  const problems: TenantInputProblem[] = [];
  const blank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  const mandatory = (parameter: TenantInputProblem['parameter']) =>
    problems.push({ parameter, code: 'cannot.be.blank', message: `The parameter \`${parameter}\` is mandatory.` });

  const { key, name, type, timezone, baseCurrency, coaTemplate, sandbox } = input;
  if (blank(key)) mandatory('key');
  else if (typeof key !== 'string' || !isValidTenantKey(key)) {
    problems.push({
      parameter: 'key',
      code: 'does.not.match.regexp',
      message: `The parameter \`key\` must match ${TENANT_KEY_PATTERN.source}.`,
      value: key,
      args: [TENANT_KEY_PATTERN.source]
    });
  } else if (sandbox === true && !isValidTenantKey(key + SANDBOX_SUFFIX)) {
    const max = 31 - SANDBOX_SUFFIX.length;
    problems.push({
      parameter: 'key',
      code: 'exceeds.max.length',
      message: `The parameter \`key\` exceeds max length of ${max} when a sandbox is requested.`,
      value: key,
      args: [max]
    });
  }

  if (blank(name)) mandatory('name');
  else if (typeof name !== 'string') problems.push({ parameter: 'name', code: 'invalid', message: 'The parameter `name` must be a string.' });
  else if (name.trim().length > MAX_NAME_LENGTH) {
    problems.push({
      parameter: 'name',
      code: 'exceeds.max.length',
      message: `The parameter \`name\` exceeds max length of ${MAX_NAME_LENGTH}.`,
      args: [MAX_NAME_LENGTH]
    });
  }

  if (type !== undefined && !TENANT_TYPES.includes(type as TenantType)) {
    problems.push({
      parameter: 'type',
      code: 'is.not.one.of.expected.enumerations',
      message: `The parameter \`type\` must be one of [ ${TENANT_TYPES.join(', ')} ] .`,
      value: type,
      args: [TENANT_TYPES]
    });
  }
  if (timezone !== undefined && (typeof timezone !== 'string' || !isValidTimeZone(timezone))) {
    problems.push({
      parameter: 'timezone',
      code: 'invalid',
      message: 'The parameter `timezone` must be an IANA time zone such as Africa/Lagos.',
      value: timezone
    });
  }
  const currencies = knownCurrencyCodes();
  if (baseCurrency !== undefined && !currencies.includes(baseCurrency as string)) {
    problems.push({
      parameter: 'baseCurrency',
      code: 'is.not.one.of.expected.enumerations',
      message: `The parameter \`baseCurrency\` must be one of [ ${currencies.join(', ')} ] .`,
      value: baseCurrency,
      args: [currencies]
    });
  }
  if (coaTemplate !== undefined && coaTemplate !== null) {
    if (typeof coaTemplate !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(coaTemplate)) {
      problems.push({ parameter: 'coaTemplate', code: 'invalid', message: 'The parameter `coaTemplate` must be a template name.', value: coaTemplate });
    } else if (!(COA_TEMPLATES as readonly string[]).includes(coaTemplate)) {
      problems.push({
        parameter: 'coaTemplate',
        code: 'is.not.one.of.expected.enumerations',
        message: `The parameter \`coaTemplate\` must be one of [ ${COA_TEMPLATES.join(', ')} ] .`,
        value: coaTemplate,
        args: [COA_TEMPLATES]
      });
    } else if (coaTemplate.length > MAX_COA_TEMPLATE_LENGTH) {
      problems.push({
        parameter: 'coaTemplate',
        code: 'exceeds.max.length',
        message: `The parameter \`coaTemplate\` exceeds max length of ${MAX_COA_TEMPLATE_LENGTH}.`,
        args: [MAX_COA_TEMPLATE_LENGTH]
      });
    }
  }
  if (sandbox !== undefined && typeof sandbox !== 'boolean') {
    problems.push({ parameter: 'sandbox', code: 'invalid', message: 'The parameter `sandbox` must be true or false.', value: sandbox });
  }
  return problems;
}

function normalize(input: ProvisionTenantInput): NormalizedInput {
  const problems = tenantInputProblems(input);
  if (problems.length) throw new TenantInputError(problems);
  return {
    key: input.key,
    name: input.name.trim(),
    type: input.type ?? 'LENDER',
    timezone: input.timezone ?? DEFAULT_TIMEZONE,
    baseCurrency: input.baseCurrency ?? DEFAULT_CURRENCY,
    coaTemplate: input.coaTemplate ?? undefined,
    sandbox: input.sandbox === true
  };
}

function differences(existing: TenantRecord, wanted: NormalizedInput, sandboxOf: string | null): string[] {
  const diff: string[] = [];
  if (existing.name !== wanted.name) diff.push('name');
  if (existing.type !== wanted.type) diff.push('type');
  if (existing.timezone !== wanted.timezone) diff.push('timezone');
  if (existing.baseCurrency !== wanted.baseCurrency) diff.push('baseCurrency');
  if ((existing.sandboxOf ?? null) !== sandboxOf) diff.push('sandboxOf');
  if (wanted.coaTemplate !== undefined && existing.config.coaTemplate !== wanted.coaTemplate) diff.push('coaTemplate');
  return diff;
}

async function provisionOne(
  wanted: NormalizedInput,
  sandboxOf: string | null,
  options: MigrateOptions
): Promise<ProvisionResult> {
  const { tenant: registered, inserted } = await insertTenant({
    key: wanted.key,
    name: wanted.name,
    type: wanted.type,
    timezone: wanted.timezone,
    baseCurrency: wanted.baseCurrency,
    sandboxOf,
    config: wanted.coaTemplate ? { coaTemplate: wanted.coaTemplate } : {}
  });

  if (!inserted) {
    const diff = differences(registered, wanted, sandboxOf);
    if (diff.length) throw new TenantConflictError(wanted.key, diff);
    if (registered.status === 'CLOSED') throw new TenantStateError(wanted.key, 'CLOSED', 'ACTIVE');
    if (registered.status !== 'PROVISIONING') return { tenant: registered, created: false };
    options.log?.(`${wanted.key}: resuming provisioning`);
  }

  await migrateTenant(wanted.key, options);
  await withTenantTx(wanted.key, (tx) => tx.query('SELECT current_user'));
  for (const { name, seed } of seeders) {
    const current = (await findTenant(wanted.key)) ?? registered;
    await withTenantTx(wanted.key, (tx) => seed(tx, current));
    options.log?.(`${wanted.key}: seeded ${name}`);
  }
  const tenant = await setTenantStatus(wanted.key, 'ACTIVE');
  options.log?.(`${wanted.key}: ACTIVE`);
  return { tenant, created: inserted };
}

/** Provision a tenant (and its sandbox twin when asked). Safe to call again with the same input. */
export async function provisionTenant(input: ProvisionTenantInput, options: MigrateOptions = {}): Promise<ProvisionResult> {
  const wanted = normalize(input);
  const result = await provisionOne(wanted, null, options);
  if (wanted.sandbox) {
    result.sandbox = await provisionOne(
      { ...wanted, key: wanted.key + SANDBOX_SUFFIX, name: `${wanted.name} (sandbox)`.slice(0, MAX_NAME_LENGTH), sandbox: false },
      wanted.key,
      options
    );
  }
  return result;
}
