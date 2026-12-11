/**
 * Every product engine passes the kernel's conformance suite (G3 "kernel API frozen"): lending's
 * LoanEngine under each accounting rule, and the stub CASA engine squad 2's engines will replace. A new
 * engine adds its own `describeEngineConformance` call here.
 */

import {
  disbursementEvent,
  loanEngine,
  LOAN_STATUS,
  repaymentEvent,
  waiveInterestEvent,
  writeOffEvent,
  type LoanAccount,
  type LoanTerms
} from '../../../../src/capabilities/lending/contract.js';
import type { Account, AccountEvent } from '../../../../src/kernel/account/contract.js';
import { Money } from '../../../../src/platform/money/index.js';
import { describeEngineConformance, type EngineScenario } from './conformance.js';
import { casa, type CasaTerms } from './stub-engines.js';

const ngn = (amount: string) => Money.of(amount, 'NGN');
const source = (id: number) => ({ type: 'LOAN_TRANSACTION', id });

const loanTerms = (accountingRule: LoanTerms['accountingRule']): LoanTerms => ({
  schedule: {
    currency: { code: 'NGN', digits: 2, inMultiplesOf: 0 },
    rounding: 'HALF_EVEN',
    principal: '100000',
    expectedDisbursementDate: '2026-01-15',
    numberOfRepayments: 3,
    repaymentEvery: 1,
    repaymentFrequency: 'MONTHS',
    loanTermFrequency: 3,
    interestRatePerPeriod: '5',
    interestRatePer: 'MONTH',
    interestMethod: 'FLAT',
    amortization: 'EQUAL_INSTALLMENTS',
    interestCalculationPeriod: 'SAME_AS_REPAYMENT_PERIOD',
    allowPartialPeriodInterest: false,
    daysInYear: 'ACTUAL',
    daysInMonth: 'ACTUAL',
    grace: { principalPayment: 0, interestPayment: 0, interestCharged: 0 }
  },
  charges: [{ chargeId: 1, time: 'DISBURSEMENT', calculation: 'FLAT', amount: '500', penalty: false }],
  accountingRule,
  strategy: 'mifos-standard-strategy'
});

const loanAccount = (terms: LoanTerms, status: number): LoanAccount => ({
  ref: { space: 'LOAN', id: 42 },
  kind: 'LOAN',
  accountNo: '000000042',
  clientId: 1,
  officeId: 1,
  productId: 1,
  currency: 'NGN',
  status,
  statusDate: '2026-01-15',
  submittedOn: '2026-01-15',
  activatedOn: status >= LOAN_STATUS.ACTIVE ? '2026-01-15' : undefined,
  terms,
  version: 1
});

/** An active loan as disbursal leaves it, with the events the engine posts over its life. */
function loanScenario(rule: LoanTerms['accountingRule']): EngineScenario<LoanTerms> {
  const terms = loanTerms(rule);
  const { event: disbursal, installments } = disbursementEvent(loanAccount(terms, LOAN_STATUS.APPROVED), { date: '2026-01-15', source: source(1) });
  const account = loanAccount(terms, LOAN_STATUS.ACTIVE);
  const balances = { PRINCIPAL: ngn('100000'), INTEREST: ngn('15000'), FEE: ngn('0'), PENALTY: ngn('0'), OVERPAYMENT: ngn('0') };
  const owing = new Map(Object.entries(balances));
  const events: AccountEvent[] = [
    disbursal,
    repaymentEvent(account, { balances: owing, installments, amount: ngn('20000'), date: '2026-02-15', source: source(2) }).event,
    waiveInterestEvent(account, { balances: owing, amount: ngn('1000'), date: '2026-02-20', source: source(3) }),
    writeOffEvent(account, { balances: owing, date: '2026-03-01', source: source(4) })
  ];
  return {
    name: `an active ${rule} loan`,
    account,
    balances,
    installments,
    events,
    allocations: [
      { amount: ngn('1200'), valueDate: '2026-02-15' },
      { amount: ngn('50000.55'), valueDate: '2026-03-15' },
      { amount: ngn('200000'), valueDate: '2026-04-15' }
    ],
    accruals: [
      { from: '2026-01-15', to: '2026-02-15' },
      { from: '2026-02-15', to: '2026-03-01' },
      { from: '2026-04-15', to: '2026-06-01' }
    ],
    scheduleFrom: ['2026-01-15', '2026-02-01'],
    // Before the first due date, on it, the day after, and long past maturity.
    classifyOn: ['2026-01-20', '2026-02-15', '2026-02-16', '2026-09-01']
  };
}

describeEngineConformance<LoanTerms>({
  engine: loanEngine,
  validTerms: [loanTerms('CASH'), loanTerms('ACCRUAL_PERIODIC'), loanTerms('ACCRUAL_UPFRONT'), loanTerms('NONE')],
  invalidTerms: [
    { ...loanTerms('CASH'), strategy: 'no-such-strategy' },
    { ...loanTerms('CASH'), accountingRule: 'BOOK' },
    { ...loanTerms('CASH'), schedule: { ...loanTerms('CASH').schedule, principal: '0' } }
  ],
  scenarios: [loanScenario('ACCRUAL_UPFRONT'), loanScenario('ACCRUAL_PERIODIC'), loanScenario('CASH')]
});

const casaAccount = (terms: CasaTerms): Account<CasaTerms> => ({
  ref: { space: 'SAVINGS', id: 7 },
  kind: 'CASA',
  accountNo: '000000007',
  clientId: 1,
  officeId: 1,
  productId: 1,
  currency: 'NGN',
  status: 300,
  statusDate: '2026-01-15',
  submittedOn: '2026-01-15',
  activatedOn: '2026-01-15',
  terms,
  version: 1
});
const deposit = (amount: string, id: number): AccountEvent => ({ type: 'TXN', valueDate: '2026-02-01', source: { type: 'SAVINGS_TRANSACTION', id }, movements: { LEDGER: ngn(amount) } });

describeEngineConformance<CasaTerms>({
  engine: casa,
  validTerms: [{ accountingRule: 'CASH' }, { accountingRule: 'NONE', minimumBalance: '100' }, { accountingRule: 'CASH', overdraftLimit: '5000' }],
  invalidTerms: [{ accountingRule: 'ACCRUAL_UPFRONT' }, {}],
  scenarios: [
    {
      name: 'a savings account with a minimum balance',
      account: casaAccount({ accountingRule: 'CASH', minimumBalance: '100' }),
      balances: { LEDGER: ngn('700'), ACCRUED: ngn('0') },
      events: [deposit('500', 1), deposit('-200', 2)],
      accruals: [{ from: '2026-01-15', to: '2026-02-15' }]
    },
    {
      name: 'an overdrawn current account',
      account: casaAccount({ accountingRule: 'CASH', overdraftLimit: '5000' }),
      balances: { LEDGER: ngn('-1200'), ACCRUED: ngn('0') },
      events: [deposit('-300', 3)]
    }
  ]
});
