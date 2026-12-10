/**
 * Charge definitions (05-modules/charges.md FR-CHG-01..03, BR-CHG-06, BR-CHG-07; Fineract `/charges`, compat
 * P4–P6). Lending capability.
 *
 *   CREATE_CHARGE  { name, chargeAppliesTo: 1, currencyCode, amount, chargeTimeType, chargeCalculationType,
 *                    chargePaymentMode?, penalty?, active?, minCap?, maxCap?, feeInterval?, feeFrequency? }
 *                                                              → { resourceId }
 *   UPDATE_CHARGE  { chargeId, ...the same fields, each optional }  → { resourceId, changes }
 *   DELETE_CHARGE  { chargeId }                                     → { resourceId }
 *
 * Rules (400 validation unless noted):
 * - Time types DISBURSEMENT(1), SPECIFIED_DUE_DATE(2), INSTALMENT_FEE(8), OVERDUE_INSTALLMENT(9) only
 *   (FR-CHG-02); calculation types per time type (./types.ts). Payment mode REGULAR(0) only.
 * - minCap and maxCap only on percentage charges, min ≤ max. feeInterval and feeFrequency both or
 *   neither, on any time type: Fineract does not tie them to overdue charges, and veend-tenant sends
 *   them with its instalment fees (P4). They drive the overdue charge's recurrence (P3 COB).
 * - 403 domain rules: a disbursement charge cannot be a penalty, an overdue charge must be one.
 * - The currency must be one the tenant has enabled (404 otherwise, Fineract's organisation-currency lookup).
 * - Names are unique among charges that are not deleted (403 data integrity).
 * - A charge attached to a loan product keeps its currency, time type and penalty flag, and cannot be
 *   deleted (BR-CHG-07, 403); it can still be deactivated or have its amount changed, which affects
 *   only loans created afterwards (BR-CHG-06: loans snapshot their charges).
 * - Delete is soft: the row stays for the loans that snapshot it.
 * [A version] Fineract's codes for the cross-field rules are not verified against the pinned version (D12).
 */

import { z, ZodError, type ZodIssue } from 'zod';
import { defineCommand } from '../../../platform/commands/define.js';
import { CommandValidationError, DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../../platform/commands/errors.js';
import { uniqueViolation, type TxHandle } from '../../../platform/tx/index.js';
import { findCurrency } from '../../../kernel/organisation/contract.js';
import { Dec } from '../../../platform/money/index.js';
import { entityId, idOf, nonNegativeDecimal, sameDecimal, text } from '../shared.js';
import { chargeNotFound, findCharge } from './store.js';
import { CALCULATION_TYPES_FOR_TIME_TYPE, CHARGE_TIME_TYPES, FEE_FREQUENCIES, isPercentage, TIME_TYPE, type Charge, type ChargeCalculationType, type ChargeTimeType } from './types.js';

/** A charge's settings, as validated together. */
interface Definition {
  name: string;
  currencyCode: string;
  amount: string;
  timeType: number;
  calculationType: number;
  penalty: boolean;
  active: boolean;
  minCap?: string;
  maxCap?: string;
  feeInterval?: number;
  feeFrequency?: number;
}

const issue = (path: string, code: string, message: string): ZodIssue => ({ code: z.ZodIssueCode.custom, path: [path], message, params: { fineractCode: code } });

function definitionIssues(d: Definition): ZodIssue[] {
  const issues: ZodIssue[] = [];
  const timeTypes = CHARGE_TIME_TYPES.map((t) => t.id);
  if (!timeTypes.includes(d.timeType)) {
    issues.push(
      issue('chargeTimeType', 'validation.msg.charge.chargeTimeType.is.not.one.of.expected.enumerations', `The parameter \`chargeTimeType\` must be one of [ ${timeTypes.join(', ')} ] .`)
    );
  } else if (!CALCULATION_TYPES_FOR_TIME_TYPE[d.timeType as ChargeTimeType].includes(d.calculationType as ChargeCalculationType)) {
    const allowed = CALCULATION_TYPES_FOR_TIME_TYPE[d.timeType as ChargeTimeType];
    issues.push(
      issue(
        'chargeCalculationType',
        'validation.msg.charge.chargeCalculationType.is.not.one.of.expected.enumerations',
        `The parameter \`chargeCalculationType\` must be one of [ ${allowed.join(', ')} ] for this charge time type.`
      )
    );
  }
  if (!isPercentage(d.calculationType)) {
    if (d.minCap !== undefined) issues.push(issue('minCap', 'validation.msg.charge.minCap.not.allowed.for.flat.charge', 'Caps apply to percentage charges only.'));
    if (d.maxCap !== undefined) issues.push(issue('maxCap', 'validation.msg.charge.maxCap.not.allowed.for.flat.charge', 'Caps apply to percentage charges only.'));
  } else if (d.minCap !== undefined && d.maxCap !== undefined && new Dec(d.minCap).greaterThan(d.maxCap)) {
    issues.push(issue('minCap', 'validation.msg.charge.minCap.is.greater.than.maxCap', 'The parameter `minCap` must not be greater than `maxCap`.'));
  }
  if ((d.feeInterval === undefined) !== (d.feeFrequency === undefined)) {
    const missing = d.feeInterval === undefined ? 'feeInterval' : 'feeFrequency';
    issues.push(issue(missing, `validation.msg.charge.${missing}.cannot.be.blank`, `The parameter \`${missing}\` is mandatory with ${missing === 'feeInterval' ? 'feeFrequency' : 'feeInterval'}.`));
  }
  return issues;
}

async function checkDefinition(tx: TxHandle, d: Definition): Promise<void> {
  const issues = definitionIssues(d);
  if (issues.length) throw new CommandValidationError('charge', new ZodError(issues));
  if (d.timeType === TIME_TYPE.DISBURSEMENT && d.penalty) {
    throw new DomainRuleError('error.msg.charge.due.at.disbursement.cannot.be.penalty', 'A charge due at disbursement cannot be a penalty', d.name);
  }
  if (d.timeType === TIME_TYPE.OVERDUE_INSTALLMENT && !d.penalty) {
    throw new DomainRuleError('error.msg.charge.overdue.must.be.penalty', 'An overdue installment charge must be a penalty', d.name);
  }
  const currency = await findCurrency(tx, d.currencyCode);
  if (!currency?.enabled) {
    throw new EntityNotFoundError('error.msg.currency.currencyCode.invalid', `Currency with identifier ${d.currencyCode} does not exist`, d.currencyCode);
  }
}

const nameTaken = (name: string) => new DataIntegrityViolationError('error.msg.charge.duplicate.name', `Charge with name \`${name}\` already exists`, 'name', name);

async function checkNameFree(tx: TxHandle, name: string, exceptId?: number): Promise<void> {
  const [row] = await tx.query('SELECT 1 FROM charge WHERE name = $1 AND NOT deleted AND ($2::bigint IS NULL OR id <> $2)', [name, exceptId ?? null]);
  if (row) throw nameTaken(name);
}

/** The products a charge is attached to. */
async function productsUsing(tx: TxHandle, chargeId: number): Promise<number> {
  const [row] = await tx.query<{ n: string }>('SELECT count(*) AS n FROM loan_product_charge WHERE charge_id = $1', [chargeId]);
  return Number(row?.n ?? 0);
}

const fields = {
  name: text(100),
  chargeAppliesTo: z.literal(1),
  currencyCode: z.string().regex(/^[A-Z]{3}$/),
  amount: nonNegativeDecimal,
  chargeTimeType: z.number().int(),
  chargeCalculationType: z.number().int(),
  chargePaymentMode: z.literal(0),
  penalty: z.boolean(),
  active: z.boolean(),
  minCap: nonNegativeDecimal.nullable(),
  maxCap: nonNegativeDecimal.nullable(),
  feeInterval: z.number().int().positive().max(32767).nullable(),
  feeFrequency: z.number().int().min(0).max(FEE_FREQUENCIES.length - 1).nullable()
};

const view = (d: Definition) => ({
  name: d.name,
  currencyCode: d.currencyCode,
  amount: d.amount,
  chargeTimeType: d.timeType,
  chargeCalculationType: d.calculationType,
  penalty: d.penalty,
  active: d.active,
  minCap: d.minCap ?? null,
  maxCap: d.maxCap ?? null,
  feeInterval: d.feeInterval ?? null,
  feeFrequency: d.feeFrequency ?? null
});

const definitionOf = (c: Charge): Definition => ({
  name: c.name,
  currencyCode: c.currencyCode,
  amount: c.amount,
  timeType: c.timeType,
  calculationType: c.calculationType,
  penalty: c.penalty,
  active: c.active,
  ...(c.minCap !== undefined ? { minCap: c.minCap } : {}),
  ...(c.maxCap !== undefined ? { maxCap: c.maxCap } : {}),
  ...(c.feeInterval !== undefined ? { feeInterval: c.feeInterval } : {}),
  ...(c.feeFrequency !== undefined ? { feeFrequency: c.feeFrequency } : {})
});

export const createCharge = defineCommand({
  type: 'CREATE_CHARGE',
  permission: 'CREATE_CHARGE',
  resource: 'charge',
  capability: 'lending',
  idempotency: 'optional',
  schema: z
    .object({
      name: fields.name,
      chargeAppliesTo: fields.chargeAppliesTo,
      currencyCode: fields.currencyCode,
      amount: fields.amount,
      chargeTimeType: fields.chargeTimeType,
      chargeCalculationType: fields.chargeCalculationType,
      chargePaymentMode: fields.chargePaymentMode.optional(),
      penalty: fields.penalty.optional(),
      active: fields.active.optional(),
      minCap: fields.minCap.optional(),
      maxCap: fields.maxCap.optional(),
      feeInterval: fields.feeInterval.optional(),
      feeFrequency: fields.feeFrequency.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const d: Definition = {
      name: payload.name,
      currencyCode: payload.currencyCode,
      amount: payload.amount,
      timeType: payload.chargeTimeType,
      calculationType: payload.chargeCalculationType,
      penalty: payload.penalty ?? false,
      active: payload.active ?? true,
      ...(payload.minCap != null ? { minCap: payload.minCap } : {}),
      ...(payload.maxCap != null ? { maxCap: payload.maxCap } : {}),
      ...(payload.feeInterval != null ? { feeInterval: payload.feeInterval } : {}),
      ...(payload.feeFrequency != null ? { feeFrequency: payload.feeFrequency } : {})
    };
    await checkDefinition(tx, d);
    await checkNameFree(tx, d.name);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO charge (name, currency_code, amount, time_type, calculation_type, is_penalty, active, min_cap, max_cap, fee_interval, fee_frequency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [d.name, d.currencyCode, d.amount, d.timeType, d.calculationType, d.penalty, d.active, d.minCap ?? null, d.maxCap ?? null, d.feeInterval ?? null, d.feeFrequency ?? null]
      );
      id = idOf(row.id);
    } catch (err) {
      throw uniqueViolation(err) === 'charge_name_unique' ? nameTaken(d.name) : err;
    }
    audit({ entity: 'charge', entityId: id, after: view(d) });
    return { result: { resourceId: id }, entity: 'charge', entityId: id };
  }
});

/** Fineract's `changes` keys for each definition field. */
const CHANGE_KEYS: Array<[keyof Definition, string]> = [
  ['name', 'name'],
  ['currencyCode', 'currencyCode'],
  ['amount', 'amount'],
  ['timeType', 'chargeTimeType'],
  ['calculationType', 'chargeCalculationType'],
  ['penalty', 'penalty'],
  ['active', 'active'],
  ['minCap', 'minCap'],
  ['maxCap', 'maxCap'],
  ['feeInterval', 'feeInterval'],
  ['feeFrequency', 'feeFrequency']
];
const DECIMAL_KEYS = new Set<keyof Definition>(['amount', 'minCap', 'maxCap']);

export const updateCharge = defineCommand({
  type: 'UPDATE_CHARGE',
  permission: 'UPDATE_CHARGE',
  resource: 'charge',
  capability: 'lending',
  idempotency: 'optional',
  schema: z
    .object({
      chargeId: entityId,
      name: fields.name.optional(),
      chargeAppliesTo: fields.chargeAppliesTo.optional(),
      currencyCode: fields.currencyCode.optional(),
      amount: fields.amount.optional(),
      chargeTimeType: fields.chargeTimeType.optional(),
      chargeCalculationType: fields.chargeCalculationType.optional(),
      chargePaymentMode: fields.chargePaymentMode.optional(),
      penalty: fields.penalty.optional(),
      active: fields.active.optional(),
      minCap: fields.minCap.optional(),
      maxCap: fields.maxCap.optional(),
      feeInterval: fields.feeInterval.optional(),
      feeFrequency: fields.feeFrequency.optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const current = await findCharge(tx, payload.chargeId, { lock: true });
    if (!current) throw chargeNotFound(payload.chargeId);
    const before = definitionOf(current);
    const next: Definition = { ...before };
    const set = <K extends keyof Definition>(key: K, value: Definition[K] | null | undefined) => {
      if (value === undefined) return;
      if (value === null) delete next[key];
      else next[key] = value;
    };
    set('name', payload.name);
    set('currencyCode', payload.currencyCode);
    set('amount', payload.amount);
    set('timeType', payload.chargeTimeType);
    set('calculationType', payload.chargeCalculationType);
    set('penalty', payload.penalty);
    set('active', payload.active);
    set('minCap', payload.minCap);
    set('maxCap', payload.maxCap);
    set('feeInterval', payload.feeInterval);
    set('feeFrequency', payload.feeFrequency);

    const changes: Record<string, unknown> = {};
    for (const [key, out] of CHANGE_KEYS) {
      const a = before[key];
      const b = next[key];
      const same = DECIMAL_KEYS.has(key) ? sameDecimal(a as string | undefined, b as string | undefined) : (a ?? null) === (b ?? null);
      if (!same) changes[out] = b === undefined ? null : DECIMAL_KEYS.has(key) ? Number(b) : b;
    }
    if (Object.keys(changes).length) {
      await checkDefinition(tx, next);
      if (next.name !== before.name) await checkNameFree(tx, next.name, current.id);
      const fixed = (['currencyCode', 'chargeTimeType', 'penalty'] as const).filter((k) => k in changes);
      if (fixed.length && (await productsUsing(tx, current.id)) > 0) {
        throw new DomainRuleError(
          'error.msg.charge.update.not.allowed.charge.attached.to.loan.product',
          `The ${fixed.join(', ')} of a charge attached to a loan product cannot change`,
          current.id
        );
      }
      try {
        await tx.execute(
          `UPDATE charge SET name = $2, currency_code = $3, amount = $4, time_type = $5, calculation_type = $6, is_penalty = $7, active = $8,
                             min_cap = $9, max_cap = $10, fee_interval = $11, fee_frequency = $12, updated_at = now()
            WHERE id = $1`,
          [
            current.id,
            next.name,
            next.currencyCode,
            next.amount,
            next.timeType,
            next.calculationType,
            next.penalty,
            next.active,
            next.minCap ?? null,
            next.maxCap ?? null,
            next.feeInterval ?? null,
            next.feeFrequency ?? null
          ]
        );
      } catch (err) {
        throw uniqueViolation(err) === 'charge_name_unique' ? nameTaken(next.name) : err;
      }
      audit({ entity: 'charge', entityId: current.id, before: view(before), after: view(next) });
    }
    return { result: { resourceId: current.id, changes }, entity: 'charge', entityId: current.id };
  }
});

export const deleteCharge = defineCommand({
  type: 'DELETE_CHARGE',
  permission: 'DELETE_CHARGE',
  resource: 'charge',
  capability: 'lending',
  idempotency: 'optional',
  schema: z.object({ chargeId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findCharge(tx, payload.chargeId, { lock: true });
    if (!current) throw chargeNotFound(payload.chargeId);
    if ((await productsUsing(tx, current.id)) > 0) {
      throw new DomainRuleError(
        'error.msg.charge.cannot.be.deleted.it.is.already.used.in.products',
        'This charge cannot be deleted, it is already used in products',
        current.id
      );
    }
    await tx.execute('UPDATE charge SET deleted = true, active = false, updated_at = now() WHERE id = $1', [current.id]);
    audit({ entity: 'charge', entityId: current.id, before: view(definitionOf(current)) });
    return { result: { resourceId: current.id }, entity: 'charge', entityId: current.id };
  }
});

export const CHARGE_COMMANDS = [createCharge, updateCharge, deleteCharge];
