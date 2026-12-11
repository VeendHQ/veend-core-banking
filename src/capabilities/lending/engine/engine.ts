/**
 * The LoanEngine: loans as a product engine on the account kernel (ADR-011; roadmap row "Lending |
 * LoanEngine"). It wraps the schedule engine, repayment allocation and periodic accrual, declares the loan
 * status machine with Fineract's codes, and turns each loan event into postings by role. It never writes
 * and never names a GL account: the kernel applies its events and the posting engine resolves the roles.
 *
 * Postings by accounting rule (processing §3; the `posting_rule` rows of kernel migration 0006):
 * - NONE posts nothing.
 * - CASH: disbursement, fees at disbursement, repayments, refunds, the principal of a write-off and
 *   recoveries after it.
 * - ACCRUAL_UPFRONT: as CASH, plus at disbursement an ACCRUAL of all scheduled interest, fees and
 *   penalties; waivers and write-offs settle the receivables.
 * - ACCRUAL_PERIODIC: as upfront, but income accrues over time (`accrue`); fees collected at disbursement
 *   are accrued and settled in the same event.
 *
 * The statement is the LOAN_PORTFOLIO role and must equal the PRINCIPAL component.
 */

import { Money } from '../../../platform/money/index.js';
import type { PostingPart } from '../../../kernel/accounting/contract.js';
import type {
  AccountEvent,
  EnginePosting,
  ProductEngine,
} from '../../../kernel/account/contract.js';
import { allocateRepayment, SCHEDULE_COMPONENTS } from './allocation.js';
import { arrearsOf } from './arrears.js';
import { accrualEvent, type DisbursementData, type LoanAccount } from './events.js';
import { LOAN_STATUS_MACHINE } from './status.js';
import { installmentsOf, loanSchedule, validateLoanTerms, type LoanTerms } from './terms.js';

export const LOAN_COMPONENTS = [...SCHEDULE_COMPONENTS, 'OVERPAYMENT'] as const;

type Part = PostingPart['part'];

function parts(entries: readonly [Part, Money, number?][]): PostingPart[] {
  return entries
    .filter(([, amount]) => !amount.isZero())
    .map(([part, amount, chargeId]) => ({
      part,
      amount,
      ...(chargeId !== undefined ? { chargeId } : {}),
    }));
}

/** The money a movement took off a component, as a positive amount. */
function reduction(event: AccountEvent, component: string, currency: string): Money {
  const moved = event.movements?.[component];
  return moved ? moved.negated() : Money.zero(currency);
}

function disbursementPostings(account: LoanAccount, event: AccountEvent): EnginePosting[] {
  const rule = account.terms.accountingRule;
  const data = event.data as unknown as DisbursementData;
  const money = (v: string) => Money.of(v, account.currency);
  const postings: EnginePosting[] = [
    {
      event: 'DISBURSEMENT',
      accountingRule: rule,
      parts: parts([['PRINCIPAL', money(data.principal)]]),
    },
  ];
  const fees = parts(
    data.disbursementFees.map(f => ['FEE', money(f.amount), f.chargeId] as [Part, Money, number])
  );
  if (fees.length > 0) {
    if (rule === 'ACCRUAL_PERIODIC')
      postings.push({ event: 'ACCRUAL', accountingRule: rule, parts: fees });
    postings.push({ event: 'FEE_AT_DISBURSEMENT', accountingRule: rule, parts: fees });
  }
  if (rule === 'ACCRUAL_UPFRONT') {
    const upfront = parts([
      ['INTEREST', money(data.upfront.INTEREST)],
      ['FEE', money(data.upfront.FEE)],
      ['PENALTY', money(data.upfront.PENALTY)],
    ]);
    if (upfront.length > 0)
      postings.push({ event: 'ACCRUAL', accountingRule: rule, parts: upfront });
  }
  return postings;
}

function accrualPostings(account: LoanAccount, event: AccountEvent): EnginePosting[] {
  const rule = account.terms.accountingRule;
  const data = event.data as Readonly<
    Record<'INTEREST' | 'FEE' | 'PENALTY', string> & { suspended?: boolean }
  >;
  const entries = (['INTEREST', 'FEE', 'PENALTY'] as const).map(
    c => [c, Money.of(data[c], account.currency)] as const
  );
  // On a non-performing loan, accrued interest goes to suspense, not income (BR-WO-04c); fees and penalties do not.
  const intoSuspense = (c: string) => data.suspended === true && c === 'INTEREST';
  const accrue = parts(
    entries.filter(([c, m]) => m.isPositive() && !intoSuspense(c)).map(([c, m]) => [c, m])
  );
  const suspend = parts(
    entries.filter(([c, m]) => m.isPositive() && intoSuspense(c)).map(([c, m]) => [c, m])
  );
  const adjust = parts(entries.filter(([, m]) => m.isNegative()).map(([c, m]) => [c, m.negated()]));
  return [
    ...(accrue.length > 0 ? [{ event: 'ACCRUAL', accountingRule: rule, parts: accrue }] : []),
    ...(suspend.length > 0
      ? [{ event: 'ACCRUAL_SUSPENDED', accountingRule: rule, parts: suspend }]
      : []),
    ...(adjust.length > 0
      ? [{ event: 'ACCRUAL_ADJUSTMENT', accountingRule: rule, parts: adjust }]
      : []),
  ];
}

/** The postings for one loan event, by role (`posting_rule`). */
export function loanPostings(account: LoanAccount, event: AccountEvent): EnginePosting[] {
  const rule = account.terms.accountingRule;
  if (rule === 'NONE') return [];
  const accrualBased = rule === 'ACCRUAL_PERIODIC' || rule === 'ACCRUAL_UPFRONT';
  const off = (component: string) => reduction(event, component, account.currency);
  const one = (postingEvent: string, ps: PostingPart[]): EnginePosting[] =>
    ps.length > 0 ? [{ event: postingEvent, accountingRule: rule, parts: ps }] : [];
  switch (event.type) {
    case 'DISBURSEMENT':
      return disbursementPostings(account, event);
    case 'REPAYMENT':
      return one(
        'REPAYMENT',
        parts([
          ['PRINCIPAL', off('PRINCIPAL')],
          ['INTEREST', off('INTEREST')],
          ['FEE', off('FEE')],
          ['PENALTY', off('PENALTY')],
          ['OVERPAYMENT', off('OVERPAYMENT').negated()],
        ])
      );
    case 'REPAYMENT_REALLOCATED': {
      const data = event.data as Readonly<Partial<Record<Part, string>>>;
      const entries = (['PRINCIPAL', 'INTEREST', 'FEE', 'PENALTY', 'OVERPAYMENT'] as const)
        .filter(p => data[p] !== undefined)
        .map(p => [p, Money.of(data[p]!, account.currency)] as const);
      return [
        ...one(
          'REPAYMENT',
          parts(entries.filter(([, m]) => m.isPositive()).map(([p, m]) => [p, m]))
        ),
        ...one(
          'REPAYMENT_ADJUSTMENT',
          parts(entries.filter(([, m]) => m.isNegative()).map(([p, m]) => [p, m.negated()]))
        ),
      ];
    }
    case 'ACCRUAL':
      return accrualBased ? accrualPostings(account, event) : [];
    case 'CHARGE_APPLIED':
      // Upfront accrual books an applied penalty at once; periodic accrual books it with the day's accrual.
      return rule === 'ACCRUAL_UPFRONT'
        ? one(
            'ACCRUAL',
            parts([
              ['PENALTY', Money.of((event.data as { PENALTY: string }).PENALTY, account.currency)],
            ])
          )
        : [];
    case 'WAIVE_INTEREST':
      return accrualBased ? one('WAIVE_INTEREST', parts([['INTEREST', off('INTEREST')]])) : [];
    case 'WRITEOFF': {
      // Interest, fees and penalties post only as far as they were booked (`data.posted`, decided
      // 2026-12-11): what was never income is not a loss.
      const { posted, suspended } = (event.data ?? {}) as {
        posted?: Readonly<Record<string, string>>;
        suspended?: string;
      };
      const booked = (c: 'INTEREST' | 'FEE' | 'PENALTY') =>
        posted ? Money.of(posted[c] ?? '0', account.currency) : off(c);
      const fromSuspense =
        accrualBased && suspended !== undefined
          ? one('WRITEOFF_SUSPENDED', parts([['INTEREST', Money.of(suspended, account.currency)]]))
          : [];
      return [
        ...fromSuspense,
        ...one(
          'WRITEOFF',
          parts(
            accrualBased
              ? [
                  ['PRINCIPAL', off('PRINCIPAL')],
                  ['INTEREST', booked('INTEREST')],
                  ['FEE', booked('FEE')],
                  ['PENALTY', booked('PENALTY')],
                ]
              : [['PRINCIPAL', off('PRINCIPAL')]]
          )
        ),
      ];
    }
    case 'INTEREST_SUSPENSE': {
      if (!accrualBased) return [];
      const change = Money.of((event.data as { INTEREST: string }).INTEREST, account.currency);
      return change.isPositive()
        ? one('INTEREST_SUSPENDED', parts([['INTEREST', change]]))
        : one('INTEREST_SUSPENSE_RELEASED', parts([['INTEREST', change.negated()]]));
    }
    case 'REFUND':
      return one('REFUND', parts([['OVERPAYMENT', off('OVERPAYMENT')]]));
    case 'RECOVERY':
      return one(
        'RECOVERY',
        parts([['TOTAL', Money.of((event.data as { amount: string }).amount, account.currency)]])
      );
    default:
      // APPROVE, UNDO_APPROVAL, REJECT, WITHDRAW and SETTLEMENT move no money. UNDO_DISBURSAL's,
      // UNDO_WRITEOFF's and REVERSAL's entries are reversed by the lifecycle; REALLOCATION's postings are made per
      // repayment by REPAYMENT_REALLOCATED.
      return [];
  }
}

export const loanEngine: ProductEngine<LoanTerms> = {
  kind: 'LOAN' as const,
  resource: 'loan',
  validateTerms: validateLoanTerms,
  openingComponents: () => LOAN_COMPONENTS.map(name => ({ name })),
  statusTransitions: LOAN_STATUS_MACHINE,
  statement: { roles: ['LOAN_PORTFOLIO'], normal: 'DEBIT' as const, components: ['PRINCIPAL'] },
  schedule: ctx =>
    installmentsOf(loanSchedule(ctx.account.terms, { date: ctx.startDate }), ctx.account.currency),
  accrue(ctx) {
    const event = accrualEvent(ctx.account, {
      installments: ctx.installments ?? [],
      from: ctx.from,
      to: ctx.to,
      source: { type: 'LOAN_ACCRUAL', id: ctx.account.ref.id },
    });
    return event ? { event } : {};
  },
  allocate: ctx =>
    allocateRepayment(ctx.account.terms.strategy, ctx.installments ?? [], ctx.amount),
  postingRequests: loanPostings,
  /**
   * Days past due as of a business date (BR-COB-01), before the product's arrears grace and tolerance,
   * which the arrears step applies with the delinquency bucket (lending's `delinquency/`).
   */
  classify(ctx) {
    const a = arrearsOf(ctx.installments ?? [], ctx.asOf, ctx.account.currency, {
      tolerance: Money.zero(ctx.account.currency),
      graceDays: 0,
    });
    return { code: a.pastDueDays > 0 ? 'OVERDUE' : 'CURRENT', daysPastDue: a.pastDueDays };
  },
};
Object.freeze(loanEngine);
