/**
 * `/charges` (Fineract [V] `ChargesApiResource`; 05-modules/charges.md §8, compat P4–P6). Lending capability.
 *
 *   GET    /charges              ChargeData[] (deleted charges left out)
 *   GET    /charges/template     options for a new charge (loan charges only, so far)
 *   GET    /charges/{chargeId}   ChargeData
 *   POST   /charges              CREATE_CHARGE → { resourceId }
 *   PUT    /charges/{chargeId}   UPDATE_CHARGE → { resourceId, changes }
 *   DELETE /charges/{chargeId}   DELETE_CHARGE → { resourceId } (soft; 403 while a product uses it)
 *
 * Reads need READ_CHARGE. The rules are in src/capabilities/lending/charges/commands.ts.
 * [A version] Field names are current Apache Fineract's, including the template's
 * `chargePaymetModeOptions` spelling; check them against D12.
 */

import type { Request } from 'express';
import {
  CHARGE_APPLIES_TO,
  CHARGE_CALCULATION_TYPES,
  CHARGE_PAYMENT_MODES,
  CHARGE_TIME_TYPES,
  enumEntry,
  FEE_FREQUENCIES,
  readCharge,
  readCharges,
  type Charge
} from '../../capabilities/lending/contract.js';
import { readCurrencies, type OrganisationCurrency } from '../../kernel/organisation/contract.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { notFound } from './errors.js';
import { commandInput, idParam, tenantKeyOf } from './inputs.js';
import { currencyData, type CurrencyData } from './organisation.js';
import { apiDecimal, type ApiDecimal, type EnumOption } from './serializers.js';

export interface ChargeData {
  id: number;
  name: string;
  active: boolean;
  penalty: boolean;
  currency: CurrencyData;
  amount: ApiDecimal;
  chargeTimeType: EnumOption;
  chargeAppliesTo: EnumOption;
  chargeCalculationType: EnumOption;
  chargePaymentMode: EnumOption;
  minCap?: ApiDecimal;
  maxCap?: ApiDecimal;
  feeInterval?: number;
  feeFrequency?: EnumOption;
}

/** A currency the tenant table does not hold (cannot happen for a stored charge): its code alone. */
const bareCurrency = (code: string): CurrencyData => ({ code, name: code, decimalPlaces: 2, nameCode: `currency.${code}`, displayLabel: `${code} [${code}]` });

export type CurrencyLookup = (code: string) => CurrencyData;

export function currencyLookup(currencies: readonly OrganisationCurrency[]): CurrencyLookup {
  const byCode = new Map(currencies.map((c) => [c.code, currencyData(c)]));
  return (code) => byCode.get(code) ?? bareCurrency(code);
}

export function chargeData(c: Charge, currency: CurrencyLookup): ChargeData {
  return {
    id: c.id,
    name: c.name,
    active: c.active,
    penalty: c.penalty,
    currency: currency(c.currencyCode),
    amount: apiDecimal(c.amount),
    chargeTimeType: enumEntry(CHARGE_TIME_TYPES, c.timeType),
    chargeAppliesTo: enumEntry(CHARGE_APPLIES_TO, 1),
    chargeCalculationType: enumEntry(CHARGE_CALCULATION_TYPES, c.calculationType),
    chargePaymentMode: enumEntry(CHARGE_PAYMENT_MODES, c.paymentMode),
    ...(c.minCap !== undefined ? { minCap: apiDecimal(c.minCap) } : {}),
    ...(c.maxCap !== undefined ? { maxCap: apiDecimal(c.maxCap) } : {}),
    ...(c.feeInterval !== undefined ? { feeInterval: c.feeInterval } : {}),
    ...(c.feeFrequency !== undefined ? { feeFrequency: enumEntry(FEE_FREQUENCIES, c.feeFrequency) } : {})
  };
}

const CHARGE_FIELDS = [
  'name',
  'chargeAppliesTo',
  'currencyCode',
  'amount',
  'chargeTimeType',
  'chargeCalculationType',
  'chargePaymentMode',
  'penalty',
  'active',
  'minCap',
  'maxCap',
  'feeInterval',
  'feeFrequency',
  // Fineract takes and ignores it for loan charges [A version].
  'monthDayFormat'
] as const;
const CHARGE_DECIMALS = ['amount', 'minCap', 'maxCap'];

function chargeInput(req: Request, extra?: Record<string, unknown>): Record<string, unknown> {
  const input = commandInput(req, { supported: CHARGE_FIELDS, decimals: CHARGE_DECIMALS, ...(extra ? { extra } : {}) });
  delete input.monthDayFormat;
  return input;
}

const chargeNotFound = (id: string | number) => notFound('error.msg.charge.id.invalid', `Charge with identifier ${id} does not exist`, id);
const chargeIdOf = (req: Request) => idParam(req, 'chargeId', chargeNotFound);

export const CHARGE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_CHARGE' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const [charges, currencies] = await Promise.all([readCharges(tenantKey), readCurrencies(tenantKey)]);
      const currency = currencyLookup(currencies);
      res.json(charges.map((c) => chargeData(c, currency)));
    }
  },
  {
    method: 'get',
    path: '/template',
    access: { permission: 'READ_CHARGE' },
    handler: async (req, res) => {
      const currencies = (await readCurrencies(tenantKeyOf(req))).filter((c) => c.enabled).map(currencyData);
      res.json({
        active: false,
        penalty: false,
        currencyOptions: currencies,
        chargeCalculationTypeOptions: CHARGE_CALCULATION_TYPES,
        chargeAppliesToOptions: CHARGE_APPLIES_TO,
        chargeTimeTypeOptions: CHARGE_TIME_TYPES,
        chargePaymetModeOptions: CHARGE_PAYMENT_MODES,
        loanChargeCalculationTypeOptions: CHARGE_CALCULATION_TYPES,
        loanChargeTimeTypeOptions: CHARGE_TIME_TYPES,
        feeFrequencyOptions: FEE_FREQUENCIES
      });
    }
  },
  {
    method: 'get',
    path: '/:chargeId',
    access: { permission: 'READ_CHARGE' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const id = chargeIdOf(req);
      const [found, currencies] = await Promise.all([readCharge(tenantKey, id), readCurrencies(tenantKey)]);
      if (!found) throw chargeNotFound(id);
      res.json(chargeData(found, currencyLookup(currencies)));
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_CHARGE', input: (req) => chargeInput(req) }),
  commandRoute({ method: 'put', path: '/:chargeId', command: 'UPDATE_CHARGE', input: (req) => chargeInput(req, { chargeId: chargeIdOf(req) }) }),
  commandRoute({ method: 'delete', path: '/:chargeId', command: 'DELETE_CHARGE', input: (req) => ({ chargeId: chargeIdOf(req) }) })
];
