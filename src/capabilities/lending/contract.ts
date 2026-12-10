/**
 * The lending capability's published surface (ADR-011; boundaries/contracts-only). Charges and loan
 * products so far (05-modules/charges.md, loan-products.md); loans join in P2/P3.
 *
 * - Importing this module registers the lending commands with the command bus.
 * - `read*` functions are for code outside a command (API GET routes): each opens a tenant transaction
 *   under the lending role, which sees the lending and kernel schemas only (S11).
 * - `chargeAmount` is the charge calculator loan commands use (FR-CHG-03).
 * - `scheduleTermsFor` / `scheduleChargeFor` map a product and a loan's terms onto the kernel schedule
 *   engine's inputs (CalculateScheduleQuery, loan-schedule-engine §7).
 */

import './register.js';
import { capabilityReader } from '../../platform/tx/index.js';
import { findCharge, listCharges } from './charges/store.js';
import type { Charge } from './charges/types.js';
import { findProduct, listProducts, listVersions, type LoanProduct, type LoanProductVersion } from './products/store.js';

export { chargeAmount, ChargeCalculationError, type ChargeBase, type ChargeTerms } from './charges/calculator.js';
export {
  CALCULATION_TYPE,
  CALCULATION_TYPES_FOR_TIME_TYPE,
  CHARGE_APPLIES_TO,
  CHARGE_CALCULATION_TYPES,
  CHARGE_PAYMENT_MODES,
  CHARGE_TIME_TYPES,
  enumEntry,
  FEE_FREQUENCIES,
  isPercentage,
  TIME_TYPE,
  type Charge,
  type EnumEntry
} from './charges/types.js';
export { isActiveOn, type GlMapping, type LoanProduct, type LoanProductVersion } from './products/store.js';
export {
  ACCOUNTING_RULES,
  AMORTIZATION_TYPES,
  DAYS_IN_MONTH_TYPES,
  DAYS_IN_YEAR_TYPES,
  FIELD_DEFAULTS,
  fromTerms,
  GL_ROLES,
  INTEREST_CALCULATION_PERIOD_TYPES,
  INTEREST_RATE_FREQUENCY_TYPES,
  INTEREST_TYPES,
  REPAYMENT_FREQUENCY_TYPES,
  TERM_FREQUENCY_TYPES,
  toTerms,
  TRANSACTION_PROCESSING_STRATEGIES,
  type LoanProductTerms,
  type ProductTermFields
} from './products/terms.js';
export { LENDING_COMMANDS } from './register.js';
export { isScheduleCharge, scheduleChargeFor, scheduleTermsFor, type LoanScheduleRequest } from './schedule/terms.js';

const lendingRead = capabilityReader('lending');

export const readCharges = (tenantKey: string): Promise<Charge[]> => lendingRead(tenantKey, listCharges);

export const readCharge = (tenantKey: string, id: number): Promise<Charge | undefined> => lendingRead(tenantKey, (tx) => findCharge(tx, id));

export const readLoanProducts = (tenantKey: string): Promise<LoanProduct[]> => lendingRead(tenantKey, listProducts);

export const readLoanProduct = (tenantKey: string, id: number): Promise<LoanProduct | undefined> => lendingRead(tenantKey, (tx) => findProduct(tx, id));

export const readProductVersions = (tenantKey: string, id: number): Promise<LoanProductVersion[] | undefined> =>
  lendingRead(tenantKey, async (tx) => ((await findProduct(tx, id)) ? listVersions(tx, id) : undefined));
