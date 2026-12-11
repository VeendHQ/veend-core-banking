/**
 * `GET /loans/{id}` as Fineract [V] 1.9 `LoanAccountData` (05-modules/loan-lifecycle.md FR-LN-10, compat L8
 * and L9; the fields veend-tenant reads are in 02-current-state/lendlot-endpoint-inventory.md §4).
 *
 * - `status` carries Fineract's flags (`pendingApproval`, `waitingForDisbursal`, `active`, `closed`,
 *   `overpaid`, ...), which veend-tenant uses as state guards.
 * - `feeChargesAtDisbursementCharged`: the fees due at disbursement, collected once disbursed.
 * - `summary` is present once the loan is disbursed, as in Fineract.
 * - `repaymentSchedule` (associations `all` or `repaymentSchedule`): period 0 is the disbursement, then
 *   the stored installments with what was paid, waived and written off. Before disbursement it is the
 *   expected schedule.
 * - `transactions` (associations `all` or `transactions`): every transaction, reversed ones with
 *   `manuallyReversed: true` (veend-tenant's `reverseRepayment` matches them by amount).
 * Dates are `[y, m, d]` arrays. Not shown yet: charges, guarantors, collateral, notes, the per-period
 * `totalPaidInAdvanceForPeriod` / `totalPaidLateForPeriod` and loan officers.
 */

import {
  AMORTIZATION_TYPES,
  DAYS_IN_MONTH_TYPES,
  DAYS_IN_YEAR_TYPES,
  enumEntry,
  INTEREST_CALCULATION_PERIOD_TYPES,
  INTEREST_RATE_FREQUENCY_TYPES,
  INTEREST_TYPES,
  LOAN_STATUS,
  LOAN_STATUS_ENUM,
  LOAN_TRANSACTION_TYPE,
  LOAN_TRANSACTION_TYPES,
  REPAYMENT_FREQUENCY_TYPES,
  TERM_FREQUENCY_TYPES,
  TRANSACTION_PROCESSING_STRATEGIES,
  type LoanStatusCode,
  type LoanTransaction,
  arrearsOf,
  type LoanView,
  type StoredInstallment
} from '../../capabilities/lending/contract.js';
import { Money } from '../../platform/money/index.js';
import { annualRate } from './loanproducts.js';
import { delinquencyRangeData } from './delinquency.js';
import type { CurrencyData } from './organisation.js';
import { amount, apiDecimal, fineractDate, type ApiDecimal, type FineractDate } from './serializers.js';

const COMPONENT = { principal: 'PRINCIPAL', interest: 'INTEREST', fee: 'FEE', penalty: 'PENALTY' } as const;
type Part = keyof typeof COMPONENT;
const PARTS = Object.keys(COMPONENT) as Part[];

const FREQUENCY_ID = { DAYS: 0, WEEKS: 1, MONTHS: 2 } as const;
const RATE_PER_ID = { MONTH: 2, YEAR: 3 } as const;

const money = (m: Money): ApiDecimal => amount(m)!;
const date = (d: string): FineractDate => fineractDate(d)!;
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export function loanStatusData(status: number) {
  const s = status as LoanStatusCode;
  const closedObligationsMet = s === LOAN_STATUS.CLOSED;
  const closedWrittenOff = s === LOAN_STATUS.WRITTEN_OFF;
  return {
    id: status,
    ...LOAN_STATUS_ENUM[s],
    pendingApproval: s === LOAN_STATUS.SUBMITTED,
    waitingForDisbursal: s === LOAN_STATUS.APPROVED,
    active: s === LOAN_STATUS.ACTIVE,
    closedObligationsMet,
    closedWrittenOff,
    closedRescheduled: false,
    closed: closedObligationsMet || closedWrittenOff,
    overpaid: s === LOAN_STATUS.OVERPAID
  };
}

/** Fineract's `LoanTransactionEnumData`: the code, the value and one flag per kind this service records. */
function transactionTypeData(type: number) {
  return {
    id: type,
    ...(LOAN_TRANSACTION_TYPES[type] ?? { code: 'loanTransactionType.invalid', value: 'Invalid' }),
    disbursement: type === LOAN_TRANSACTION_TYPE.DISBURSEMENT,
    repaymentAtDisbursement: type === LOAN_TRANSACTION_TYPE.REPAYMENT_AT_DISBURSEMENT,
    repayment: type === LOAN_TRANSACTION_TYPE.REPAYMENT,
    waiveInterest: type === LOAN_TRANSACTION_TYPE.WAIVE_INTEREST,
    waiveCharges: false,
    accrual: type === LOAN_TRANSACTION_TYPE.ACCRUAL,
    writeOff: type === LOAN_TRANSACTION_TYPE.WRITEOFF,
    recoveryRepayment: type === LOAN_TRANSACTION_TYPE.RECOVERY_REPAYMENT,
    creditBalanceRefund: type === LOAN_TRANSACTION_TYPE.CREDIT_BALANCE_REFUND,
    contra: false
  };
}

export function loanTransactionData(t: LoanTransaction, view: LoanView, currency: CurrencyData) {
  return {
    id: t.id,
    officeId: view.loan.account.officeId,
    type: transactionTypeData(t.type),
    date: date(t.date),
    currency,
    ...(t.paymentTypeId !== undefined ? { paymentDetailData: { paymentType: { id: t.paymentTypeId } } } : {}),
    amount: money(t.amount),
    principalPortion: money(t.principal),
    interestPortion: money(t.interest),
    feeChargesPortion: money(t.fee),
    penaltyChargesPortion: money(t.penalty),
    overpaymentPortion: money(t.overpayment),
    outstandingLoanBalance: money(t.outstandingAfter),
    ...(t.externalId !== undefined ? { externalId: t.externalId } : {}),
    submittedOnDate: date(t.createdAt.toISOString().slice(0, 10)),
    manuallyReversed: t.reversed,
    ...(t.reversedOn !== undefined ? { reversedOnDate: date(t.reversedOn) } : {})
  };
}

interface Sums {
  due: Record<Part, Money>;
  paid: Record<Part, Money>;
  waived: Record<Part, Money>;
  writtenOff: Record<Part, Money>;
  outstanding: Record<Part, Money>;
  overdue: Record<Part, Money>;
}

function installmentParts(i: StoredInstallment, currency: string) {
  const get = (r: Readonly<Record<string, Money>> | undefined, p: Part) => r?.[COMPONENT[p]] ?? Money.zero(currency);
  const by = (r: Readonly<Record<string, Money>> | undefined) => Object.fromEntries(PARTS.map((p) => [p, get(r, p)])) as Record<Part, Money>;
  const due = by(i.components);
  const paid = by(i.settled.paid);
  const waived = by(i.settled.waived);
  const writtenOff = by(i.settled.writtenOff);
  const outstanding = Object.fromEntries(PARTS.map((p) => [p, due[p].minus(paid[p]).minus(waived[p]).minus(writtenOff[p])])) as Record<Part, Money>;
  return { due, paid, waived, writtenOff, outstanding };
}

const total = (r: Record<Part, Money>): Money => r.principal.plus(r.interest).plus(r.fee).plus(r.penalty);

function sums(view: LoanView, businessDate: string): Sums {
  const currency = view.loan.account.currency;
  const zero = () => Object.fromEntries(PARTS.map((p) => [p, Money.zero(currency)])) as Record<Part, Money>;
  const s: Sums = { due: zero(), paid: zero(), waived: zero(), writtenOff: zero(), outstanding: zero(), overdue: zero() };
  for (const i of view.installments) {
    const parts = installmentParts(i, currency);
    for (const p of PARTS) {
      s.due[p] = s.due[p].plus(parts.due[p]);
      s.paid[p] = s.paid[p].plus(parts.paid[p]);
      s.waived[p] = s.waived[p].plus(parts.waived[p]);
      s.writtenOff[p] = s.writtenOff[p].plus(parts.writtenOff[p]);
      s.outstanding[p] = s.outstanding[p].plus(parts.outstanding[p]);
      if (i.dueDate < businessDate) s.overdue[p] = s.overdue[p].plus(parts.outstanding[p]);
    }
  }
  return s;
}

const principalOf = (view: LoanView): Money => Money.fromDb(view.loan.disbursedPrincipal ?? view.loan.approvedPrincipal ?? view.loan.proposedPrincipal, view.loan.account.currency);
const disbursementDateOf = (view: LoanView): string => view.loan.disbursedOn ?? view.loan.expectedDisbursementDate;

function summaryData(view: LoanView, s: Sums, currency: CurrencyData, businessDate: string) {
  const fees = view.disbursementFees;
  const feeCharged = s.due.fee.plus(fees);
  const feePaid = s.paid.fee.plus(fees);
  const charged = { ...s.due, fee: feeCharged };
  const paid = { ...s.paid, fee: feePaid };
  const totalWaived = total(s.waived);
  const totalWrittenOff = total(s.writtenOff);
  const overdueSince = view.installments.find((i) => i.dueDate < businessDate && !total(installmentParts(i, view.loan.account.currency).outstanding).isZero());
  return {
    currency,
    principalDisbursed: money(principalOf(view)),
    principalPaid: money(s.paid.principal),
    principalWrittenOff: money(s.writtenOff.principal),
    principalOutstanding: money(s.outstanding.principal),
    principalOverdue: money(s.overdue.principal),
    interestCharged: money(s.due.interest),
    interestPaid: money(s.paid.interest),
    interestWaived: money(s.waived.interest),
    interestWrittenOff: money(s.writtenOff.interest),
    interestOutstanding: money(s.outstanding.interest),
    interestOverdue: money(s.overdue.interest),
    feeChargesCharged: money(feeCharged),
    feeChargesDueAtDisbursementCharged: money(fees),
    feeChargesPaid: money(feePaid),
    feeChargesWaived: money(s.waived.fee),
    feeChargesWrittenOff: money(s.writtenOff.fee),
    feeChargesOutstanding: money(s.outstanding.fee),
    feeChargesOverdue: money(s.overdue.fee),
    penaltyChargesCharged: money(s.due.penalty),
    penaltyChargesPaid: money(s.paid.penalty),
    penaltyChargesWaived: money(s.waived.penalty),
    penaltyChargesWrittenOff: money(s.writtenOff.penalty),
    penaltyChargesOutstanding: money(s.outstanding.penalty),
    penaltyChargesOverdue: money(s.overdue.penalty),
    totalExpectedRepayment: money(total(charged)),
    totalRepayment: money(total(paid)),
    totalExpectedCostOfLoan: money(charged.interest.plus(charged.fee).plus(charged.penalty)),
    totalCostOfLoan: money(paid.interest.plus(paid.fee).plus(paid.penalty)),
    totalWaived: money(totalWaived),
    totalWrittenOff: money(totalWrittenOff),
    totalOutstanding: money(total(s.outstanding)),
    totalOverdue: money(total(s.overdue)),
    ...(overdueSince ? { overdueSinceDate: date(overdueSince.dueDate) } : {}),
    // Fineract leaves these out until set: the write-off's reason (FR-WO-01) and recoveries since (FR-WO-03).
    ...(view.loan.writeoffReasonId !== undefined ? { writeoffReasonId: view.loan.writeoffReasonId } : {}),
    ...(view.loan.totalRecovered !== undefined ? { totalRecovered: money(Money.fromDb(view.loan.totalRecovered, view.loan.account.currency)) } : {})
  };
}

function scheduleData(view: LoanView, s: Sums, currency: CurrencyData, businessDate: string) {
  const ccy = view.loan.account.currency;
  const disbursed = view.loan.disbursedOn !== undefined;
  const principal = principalOf(view);
  const fees = view.disbursementFees;
  const zero = money(Money.zero(ccy));
  const disbursement = {
    dueDate: date(disbursementDateOf(view)),
    principalDisbursed: money(principal),
    principalLoanBalanceOutstanding: money(principal),
    feeChargesDue: money(fees),
    feeChargesPaid: money(disbursed ? fees : Money.zero(ccy)),
    feeChargesOutstanding: money(disbursed ? Money.zero(ccy) : fees),
    totalOriginalDueForPeriod: money(fees),
    totalDueForPeriod: money(fees),
    totalPaidForPeriod: money(disbursed ? fees : Money.zero(ccy)),
    totalOutstandingForPeriod: money(disbursed ? Money.zero(ccy) : fees),
    totalActualCostOfLoanForPeriod: money(fees),
    totalCredits: zero,
    downPaymentPeriod: false
  };
  let balance = principal;
  const periods = view.installments.map((i) => {
    const parts = installmentParts(i, ccy);
    balance = balance.minus(parts.due.principal);
    const outstanding = total(parts.outstanding);
    return {
      period: i.number,
      fromDate: date(i.fromDate),
      dueDate: date(i.dueDate),
      ...(i.completedOn !== undefined ? { obligationsMetOnDate: date(i.completedOn) } : {}),
      complete: i.completedOn !== undefined,
      daysInPeriod: daysBetween(i.fromDate, i.dueDate),
      principalOriginalDue: money(parts.due.principal),
      principalDue: money(parts.due.principal),
      principalPaid: money(parts.paid.principal),
      principalWrittenOff: money(parts.writtenOff.principal),
      principalOutstanding: money(parts.outstanding.principal),
      principalLoanBalanceOutstanding: money(balance),
      interestOriginalDue: money(parts.due.interest),
      interestDue: money(parts.due.interest),
      interestPaid: money(parts.paid.interest),
      interestWaived: money(parts.waived.interest),
      interestWrittenOff: money(parts.writtenOff.interest),
      interestOutstanding: money(parts.outstanding.interest),
      feeChargesDue: money(parts.due.fee),
      feeChargesPaid: money(parts.paid.fee),
      feeChargesWaived: money(parts.waived.fee),
      feeChargesWrittenOff: money(parts.writtenOff.fee),
      feeChargesOutstanding: money(parts.outstanding.fee),
      penaltyChargesDue: money(parts.due.penalty),
      penaltyChargesPaid: money(parts.paid.penalty),
      penaltyChargesWaived: money(parts.waived.penalty),
      penaltyChargesWrittenOff: money(parts.writtenOff.penalty),
      penaltyChargesOutstanding: money(parts.outstanding.penalty),
      totalOriginalDueForPeriod: money(total(parts.due)),
      totalDueForPeriod: money(total(parts.due)),
      totalPaidForPeriod: money(total(parts.paid)),
      totalWaivedForPeriod: money(total(parts.waived)),
      totalWrittenOffForPeriod: money(total(parts.writtenOff)),
      totalOutstandingForPeriod: money(outstanding),
      ...(i.dueDate < businessDate ? { totalOverdue: money(outstanding) } : {}),
      totalActualCostOfLoanForPeriod: money(parts.due.interest.plus(parts.due.fee).plus(parts.due.penalty)),
      totalInstallmentAmountForPeriod: money(parts.due.principal.plus(parts.due.interest)),
      totalCredits: zero,
      downPaymentPeriod: false
    };
  });
  const feeCharged = s.due.fee.plus(fees);
  const paidFees = disbursed ? fees : Money.zero(ccy);
  const expected = total({ ...s.due, fee: feeCharged });
  const repaid = total({ ...s.paid, fee: s.paid.fee.plus(paidFees) });
  // The contractual last instalment: an additional (after-maturity penalty) instalment moves neither the term nor the maturity date.
  const last = [...view.installments].reverse().find((i) => i.additional !== true);
  return {
    currency,
    loanTermInDays: last ? daysBetween(disbursementDateOf(view), last.dueDate) : 0,
    totalPrincipalDisbursed: money(principal),
    totalPrincipalExpected: money(s.due.principal),
    totalPrincipalPaid: money(s.paid.principal),
    totalInterestCharged: money(s.due.interest),
    totalFeeChargesCharged: money(feeCharged),
    totalPenaltyChargesCharged: money(s.due.penalty),
    totalWaived: money(total(s.waived)),
    totalWrittenOff: money(total(s.writtenOff)),
    totalRepaymentExpected: money(expected),
    totalRepayment: money(repaid),
    totalOutstanding: money(expected.minus(repaid).minus(total(s.waived)).minus(total(s.writtenOff))),
    totalCredits: zero,
    periods: [disbursement, ...periods]
  };
}

export type LoanAssociation = 'repaymentSchedule' | 'transactions';

/**
 * Fineract's `CollectionData` (`delinquent`), computed as of the business date from the stored schedule
 * (BR-COB-01, BR-COB-02). Before disbursement and once closed it is Fineract's template: zeros, no dates.
 * [A version] Fineract 1.9 ignores `inArrearsTolerance` here; we apply it, as classification does.
 * [A version] last payment = last repayment: Fineract also counts some refund types we do not book.
 */
export function collectionData(view: LoanView, businessDate: string) {
  const { loan } = view;
  const currency = loan.account.currency;
  const approved = Money.fromDb(loan.approvedPrincipal ?? loan.proposedPrincipal, currency);
  const disbursed = loan.disbursedPrincipal !== undefined ? Money.fromDb(loan.disbursedPrincipal, currency) : Money.zero(currency);
  const zero = money(Money.zero(currency));
  const active = loan.account.status === LOAN_STATUS.ACTIVE && loan.disbursedOn !== undefined;
  const a = active ? arrearsOf(view.installments, businessDate, currency, view.arrearsSettings) : undefined;
  const last = view.lastRepayment;
  return {
    availableDisbursementAmount: money(loan.approvedPrincipal !== undefined ? approved.minus(disbursed) : Money.zero(currency)),
    pastDueDays: a?.pastDueDays ?? 0,
    ...(a?.nextDueDate ? { nextPaymentDueDate: date(a.nextDueDate) } : {}),
    delinquentDays: a?.delinquentDays ?? 0,
    ...(a?.delinquentDate ? { delinquentDate: date(a.delinquentDate) } : {}),
    delinquentAmount: a ? money(a.overdueAmount) : zero,
    ...(last ? { lastPaymentDate: date(last.date) } : {}),
    lastPaymentAmount: last ? money(last.amount) : zero,
    ...(last ? { lastRepaymentDate: date(last.date) } : {}),
    lastRepaymentAmount: last ? money(last.amount) : zero
  };
}


export function loanAccountData(view: LoanView, currencyBase: CurrencyData, businessDate: string, associations: ReadonlySet<LoanAssociation>) {
  const { loan, client, product } = view;
  const { account } = loan;
  const t = account.terms.schedule;
  const currency: CurrencyData = { ...currencyBase, decimalPlaces: t.currency.digits, inMultiplesOf: t.currency.inMultiplesOf };
  const s = sums(view, businessDate);
  const strategy = TRANSACTION_PROCESSING_STRATEGIES.find((x) => x.code === account.terms.strategy);
  // The contractual last instalment: an additional (after-maturity penalty) instalment moves neither the term nor the maturity date.
  const last = [...view.installments].reverse().find((i) => i.additional !== true);
  const disbursed = loan.disbursedOn !== undefined;
  const timeline = {
    submittedOnDate: date(loan.submittedOn),
    submittedByUsername: loan.submittedBy,
    expectedDisbursementDate: date(loan.expectedDisbursementDate),
    ...(loan.approvedOn !== undefined ? { approvedOnDate: date(loan.approvedOn), approvedByUsername: loan.approvedBy } : {}),
    ...(loan.rejectedOn !== undefined ? { rejectedOnDate: date(loan.rejectedOn), rejectedByUsername: loan.rejectedBy } : {}),
    ...(loan.withdrawnOn !== undefined ? { withdrawnOnDate: date(loan.withdrawnOn), withdrawnByUsername: loan.withdrawnBy } : {}),
    ...(disbursed ? { actualDisbursementDate: date(loan.disbursedOn!), disbursedByUsername: loan.disbursedBy } : {}),
    ...(last ? { expectedMaturityDate: date(last.dueDate) } : {}),
    ...(account.closedOn !== undefined ? { closedOnDate: date(account.closedOn) } : {})
  };
  const proposed = Money.fromDb(loan.proposedPrincipal, account.currency);
  const approved = loan.approvedPrincipal !== undefined ? Money.fromDb(loan.approvedPrincipal, account.currency) : proposed;
  const principal = principalOf(view);
  const delinquent = collectionData(view, businessDate);
  return {
    id: loan.id,
    accountNo: account.accountNo,
    ...(account.externalId !== undefined ? { externalId: account.externalId } : {}),
    status: loanStatusData(account.status),
    clientId: client.id,
    clientAccountNo: client.accountNo,
    clientName: client.displayName,
    clientOfficeId: client.officeId,
    loanProductId: product.id,
    loanProductName: product.name,
    ...(product.description ? { loanProductDescription: product.description } : {}),
    isLoanProductLinkedToFloatingRate: false,
    loanType: { id: 1, code: 'accountType.individual', value: 'Individual' },
    currency,
    principal: money(principal),
    approvedPrincipal: money(approved),
    proposedPrincipal: money(proposed),
    netDisbursalAmount: money(principal.minus(view.disbursementFees)),
    termFrequency: t.loanTermFrequency,
    termPeriodFrequencyType: enumEntry(TERM_FREQUENCY_TYPES, FREQUENCY_ID[t.repaymentFrequency]),
    numberOfRepayments: t.numberOfRepayments,
    repaymentEvery: t.repaymentEvery,
    repaymentFrequencyType: enumEntry(REPAYMENT_FREQUENCY_TYPES, FREQUENCY_ID[t.repaymentFrequency]),
    ...(t.repaymentsStartingFromDate !== undefined ? { expectedFirstRepaymentOnDate: date(t.repaymentsStartingFromDate) } : {}),
    interestRatePerPeriod: apiDecimal(t.interestRatePerPeriod),
    interestRateFrequencyType: enumEntry(INTEREST_RATE_FREQUENCY_TYPES, RATE_PER_ID[t.interestRatePer]),
    annualInterestRate: annualRate(t.interestRatePerPeriod, t.interestRatePer),
    isFloatingInterestRate: false,
    amortizationType: enumEntry(AMORTIZATION_TYPES, t.amortization === 'EQUAL_PRINCIPAL' ? 0 : 1),
    interestType: enumEntry(INTEREST_TYPES, t.interestMethod === 'DECLINING_BALANCE' ? 0 : 1),
    interestCalculationPeriodType: enumEntry(INTEREST_CALCULATION_PERIOD_TYPES, t.interestCalculationPeriod === 'DAILY' ? 0 : 1),
    allowPartialPeriodInterestCalcualtion: t.allowPartialPeriodInterest,
    transactionProcessingStrategyCode: account.terms.strategy,
    ...(strategy ? { transactionProcessingStrategyName: strategy.name } : {}),
    graceOnPrincipalPayment: t.grace.principalPayment,
    graceOnInterestPayment: t.grace.interestPayment,
    graceOnInterestCharged: t.grace.interestCharged,
    daysInMonthType: enumEntry(DAYS_IN_MONTH_TYPES, t.daysInMonth === 'ACTUAL' ? 1 : t.daysInMonth),
    daysInYearType: enumEntry(DAYS_IN_YEAR_TYPES, t.daysInYear === 'ACTUAL' ? 1 : t.daysInYear),
    isInterestRecalculationEnabled: false,
    multiDisburseLoan: false,
    canDisburse: account.status === LOAN_STATUS.APPROVED,
    canUseForTopup: false,
    isTopup: false,
    timeline,
    feeChargesAtDisbursementCharged: money(view.disbursementFees),
    ...(disbursed ? { summary: summaryData(view, s, currency, businessDate) } : {}),
    // [A version] Fineract's arrears ageing counts a loan in arrears once past due beyond its grace.
    inArrears: delinquent.delinquentDays > 0,
    delinquent,
    ...(view.delinquencyRange ? { delinquencyRange: delinquencyRangeData(view.delinquencyRange) } : {}),
    isNPA: loan.npa,
    // [Extension] BR-COB-07: close of business found the loan's records disagreeing; it takes no commands.
    ...(loan.integrityHold ? { integrityHold: { onDate: date(loan.integrityHold.on), issues: loan.integrityHold.issues } } : {}),
    ...(associations.has('repaymentSchedule') ? { repaymentSchedule: scheduleData(view, s, currency, businessDate) } : {}),
    ...(associations.has('transactions') && view.transactions ? { transactions: view.transactions.map((x) => loanTransactionData(x, view, currency)) } : {})
  };
}
