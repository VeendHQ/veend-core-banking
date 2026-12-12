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
 * - The LoanEngine (`loanEngine`, registered for LOAN accounts) and its pure event builders: the loan
 *   lifecycle and transaction commands hand their results to the account kernel's `applyEvent`.
 * - Loans (05-modules/loan-lifecycle.md): the read model's data (`readLoan`, `readLoans`), and the loan's
 *   custom fields for `/datatables` (`readLoanAttributes`, `readLoanDatatableQuery`).
 */

import './register.js';
import { capabilityReader } from '../../platform/tx/index.js';
import { queryEntries, type Datatable, type QueriedEntry } from '../../kernel/attributes/contract.js';
import { findCharge, listCharges } from './charges/store.js';
import type { Charge } from './charges/types.js';
import { findProduct, listProducts, listVersions, type LoanProduct, type LoanProductVersion } from './products/store.js';
import { findLoan, findTransactionByExternalId } from './loans/store.js';
import { loanIdByExternalId, loanView, loanViews, type LoanView, type LoanViewOptions } from './loans/view.js';
import { activeLoansSummary, agingDetail, type ActiveLoansSummaryParams, type ReportResult } from './loans/snapshots.js';
import { findBucket, findRange, listBuckets, listRanges, tagHistory, type DelinquencyBucket, type DelinquencyRange, type DelinquencyTag } from './delinquency/store.js';
import {
  findCategory,
  findCriteria,
  findEntry,
  listCategories,
  listCriteria,
  listEntries,
  queryLines,
  type LineQuery,
  type ProvisionCategory,
  type ProvisioningCriteria,
  type ProvisioningEntry,
  type StoredLine
} from './provisioning/store.js';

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
export { arrearsOf, installmentOutstanding, overlaps, rangeFor, type Arrears, type ArrearsSettings, type DelinquencyRangeBand } from './engine/arrears.js';
export type { DelinquencyBucket, DelinquencyRange, DelinquencyTag } from './delinquency/store.js';
export { isNonPerforming } from './loans/npa.js';
export {
  againstPrevious,
  classifyPositions,
  definitionFor,
  EXPOSURE_BASES,
  exposureOf,
  lineKey,
  provisionLines,
  rangesOverlap,
  reservedFor,
  type CriteriaTerms,
  type ExposureBasis,
  type LineKey,
  type LoanPosition,
  type PreviousLine,
  type ProvisionLine,
  type ProvisioningDefinition
} from './provisioning/calculate.js';
export type { CriteriaDefinition, LineQuery, ProvisionCategory, ProvisioningCriteria, ProvisioningEntry, StoredLine } from './provisioning/store.js';
export { categoryNotFound, criteriaNotFound, entryNotFound } from './provisioning/store.js';
export { integrityIssues, type IntegrityIssue } from './engine/integrity.js';
export {
  installmentHolding,
  nextOccurrence,
  overduePenalties,
  type OverdueCharge,
  type PenaltyInstallment,
  type PenaltySettings,
  type PlannedPenalty
} from './engine/penalties.js';
export { accruedToDate, accrualBetween, type AccruedComponents } from './engine/accrual.js';
export { allocateRepayment, COMPONENT_ORDER, outstandingOf, SCHEDULE_COMPONENTS, type ScheduleComponent } from './engine/allocation.js';
export { LOAN_COMPONENTS, loanEngine, loanPostings } from './engine/engine.js';
export {
  accrualEvent,
  allocatedTransactionEvent,
  disbursementEvent,
  LOAN_EVENT_TYPES,
  LoanEventError,
  reallocatedRepaymentEvent,
  reallocationEvent,
  refundEvent,
  repaymentEvent,
  transactionReversalEvent,
  settlementEvent,
  statusMoveAfter,
  totalOutstanding,
  transitionEvent,
  undoDisbursalEvent,
  waiveInterestEvent,
  undoWriteOffEvent,
  writeOffEvent,
  type DisbursementData,
  type LoanAccount,
  type LoanEventType
} from './engine/events.js';
export {
  portionsDelta,
  REPLAY_PARTS,
  REPLAY_KINDS,
  replayOrder,
  replayRepayments,
  replayTransactions,
  repaymentMovements,
  transactionMovements,
  type Portions,
  type Replay,
  type ReplayedTransaction,
  type ReplayKind,
  type ReplayPart,
  type ReplayTransaction
} from './engine/replay.js';
export { LOAN_STATUS, LOAN_STATUS_ENUM, LOAN_STATUS_MACHINE, REPAYABLE_STATUSES, type LoanStatusCode } from './engine/status.js';
export {
  ALLOCATION_STRATEGY_CODES,
  installmentsOf,
  LOAN_ACCOUNTING_RULES,
  loanSchedule,
  LoanTermsError,
  validateLoanTerms,
  type AllocationStrategyCode,
  type LoanTerms
} from './engine/terms.js';
export {
  LOAN_TRANSACTION_TYPE,
  LOAN_TRANSACTION_TYPES,
  type Loan,
  type LoanRecord,
  type LoanTransaction,
  type StoredInstallment
} from './loans/store.js';
export type { LoanView, LoanViewOptions } from './loans/view.js';
export {
  ACTIVE_LOANS_SUMMARY_COLUMNS,
  AGING_DETAIL_COLUMNS,
  daysInArrearsBand,
  officeLabel,
  SNAPSHOT_RETENTION_DAYS,
  weeksInArrearsBand,
  type ActiveLoansSummaryParams,
  type ReportResult,
  type ReportSource
} from './loans/snapshots.js';
export { isScheduleCharge, scheduleChargeFor, scheduleTermsFor, type LoanScheduleRequest } from './schedule/terms.js';

const lendingRead = capabilityReader('lending');

export const readCharges = (tenantKey: string): Promise<Charge[]> => lendingRead(tenantKey, listCharges);

export const readCharge = (tenantKey: string, id: number): Promise<Charge | undefined> => lendingRead(tenantKey, (tx) => findCharge(tx, id));

export const readLoanProducts = (tenantKey: string): Promise<LoanProduct[]> => lendingRead(tenantKey, listProducts);

export const readLoanProduct = (tenantKey: string, id: number): Promise<LoanProduct | undefined> => lendingRead(tenantKey, (tx) => findProduct(tx, id));

export const readProductVersions = (tenantKey: string, id: number): Promise<LoanProductVersion[] | undefined> =>
  lendingRead(tenantKey, async (tx) => ((await findProduct(tx, id)) ? listVersions(tx, id) : undefined));

export const readLoan = (tenantKey: string, id: number, options: LoanViewOptions = {}): Promise<LoanView | undefined> =>
  lendingRead(tenantKey, (tx) => loanView(tx, id, options));

export const readLoanIdByExternalId = (tenantKey: string, externalId: string): Promise<number | undefined> =>
  lendingRead(tenantKey, (tx) => loanIdByExternalId(tx, externalId));

/** The transaction with this external id: on this loan, or undefined (compat: reversal by reference, FR-TXN-05). */
export const readLoanTransactionIdByExternalId = (tenantKey: string, loanId: number, externalId: string): Promise<number | undefined> =>
  lendingRead(tenantKey, async (tx) => {
    const found = await findTransactionByExternalId(tx, externalId);
    return found && found.loanId === loanId ? found.id : undefined;
  });

export const readLoans = (
  tenantKey: string,
  filter: { clientId?: number; externalId?: string; limit?: number; offset?: number }
): Promise<{ total: number; views: LoanView[] }> => lendingRead(tenantKey, (tx) => loanViews(tx, filter));

/** The loan's custom fields (the `loan.attributes` document), or undefined when there is no such loan. */
export const readLoanAttributes = (tenantKey: string, id: number): Promise<Record<string, unknown> | undefined> =>
  lendingRead(tenantKey, async (tx) => (await findLoan(tx, id))?.attributes);

/** `/datatables/{name}/query` for a loan datatable: the `loan` table is the lending capability's. */
export const readLoanDatatableQuery = (tenantKey: string, datatable: Datatable, column: string, value: unknown, limit: number): Promise<QueriedEntry[]> =>
  lendingRead(tenantKey, (tx) => queryEntries(tx, datatable, column, value, limit));

export const readDelinquencyRanges = (tenantKey: string): Promise<DelinquencyRange[]> => lendingRead(tenantKey, listRanges);

export const readDelinquencyRange = (tenantKey: string, id: number): Promise<DelinquencyRange | undefined> => lendingRead(tenantKey, (tx) => findRange(tx, id));

export const readDelinquencyBuckets = (tenantKey: string): Promise<DelinquencyBucket[]> => lendingRead(tenantKey, listBuckets);

export const readDelinquencyBucket = (tenantKey: string, id: number): Promise<DelinquencyBucket | undefined> => lendingRead(tenantKey, (tx) => findBucket(tx, id));

/** The loan's delinquency tag history, newest first; undefined when there is no such loan. */
export const readLoanDelinquencyTags = (tenantKey: string, loanId: number): Promise<DelinquencyTag[] | undefined> =>
  lendingRead(tenantKey, async (tx) => ((await findLoan(tx, loanId)) ? tagHistory(tx, loanId) : undefined));

/** `Aging Detail` (compat R3), from the latest COB snapshot (live before the first run). */
export const readAgingDetail = (tenantKey: string, params: { officeId: number; businessDate: string }): Promise<ReportResult> =>
  lendingRead(tenantKey, (tx) => agingDetail(tx, params));

/** `ActiveLoansSummary` (compat R1/R2), from the latest COB snapshot (live before the first run). */
export const readActiveLoansSummary = (tenantKey: string, params: ActiveLoansSummaryParams): Promise<ReportResult> =>
  lendingRead(tenantKey, (tx) => activeLoansSummary(tx, params));

export const readProvisionCategories = (tenantKey: string): Promise<ProvisionCategory[]> => lendingRead(tenantKey, listCategories);

export const readProvisionCategory = (tenantKey: string, id: number): Promise<ProvisionCategory | undefined> => lendingRead(tenantKey, (tx) => findCategory(tx, id));

export const readProvisioningCriteriaList = (tenantKey: string): Promise<ProvisioningCriteria[]> => lendingRead(tenantKey, listCriteria);

export const readProvisioningCriteria = (tenantKey: string, id: number): Promise<ProvisioningCriteria | undefined> =>
  lendingRead(tenantKey, (tx) => findCriteria(tx, id));

/** The provisioning criteria template: every category, and the loan products not yet in a criteria. */
export const readProvisioningTemplate = (tenantKey: string): Promise<{ categories: ProvisionCategory[]; products: { id: number; name: string }[] }> =>
  lendingRead(tenantKey, async (tx) => {
    const mapped = new Set((await listCriteria(tx)).flatMap((c) => c.products.map((p) => p.id)));
    return {
      categories: await listCategories(tx),
      products: (await listProducts(tx)).filter((p) => !mapped.has(p.id)).map((p) => ({ id: p.id, name: p.name }))
    };
  });

export const readProvisioningEntries = (tenantKey: string, page: { offset: number; limit: number }): Promise<{ total: number; items: ProvisioningEntry[] }> =>
  lendingRead(tenantKey, (tx) => listEntries(tx, page));

export const readProvisioningEntry = (tenantKey: string, id: number): Promise<ProvisioningEntry | undefined> => lendingRead(tenantKey, (tx) => findEntry(tx, id));

export const readProvisioningLines = (tenantKey: string, query: LineQuery): Promise<{ total: number; items: StoredLine[] }> =>
  lendingRead(tenantKey, (tx) => queryLines(tx, query));
