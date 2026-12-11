/**
 * The `ProductEngine` contract (ADR-011 decision 3; architecture review §3.2; hand-off §5.4). Loans, CASA,
 * commitment plans, term deposits and investor FDs are all `financial_account`s; what differs is the
 * engine. The kernel gives every engine accounts, balance components, a status machine with history,
 * holds and statements; an engine supplies the product rules.
 *
 * An engine is pure: it reads what the kernel hands it and returns decisions (components, postings,
 * allocations, a classification). It never writes, and never names a GL account: it describes postings
 * by role and the ledger resolves them (hand-off §5.3).
 *
 * Frozen at G3 ("kernel API frozen"); until then it can change, after it only by ADR.
 */

import type { Money } from '../../platform/money/index.js';
import type { PostingRequest } from '../accounting/contract.js';

export const ACCOUNT_KINDS = ['LOAN', 'CASA', 'COMMITMENT', 'TERM_DEPOSIT', 'INVESTOR_FD'] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

/** Fineract numbers loans and savings-type accounts separately; an account's id is unique in its space. */
export type IdSpace = 'LOAN' | 'SAVINGS';
export const ID_SPACE: Readonly<Record<AccountKind, IdSpace>> = Object.freeze({
  LOAN: 'LOAN',
  CASA: 'SAVINGS',
  COMMITMENT: 'SAVINGS',
  TERM_DEPOSIT: 'SAVINGS',
  // [A] assumed a savings-type account until D3.
  INVESTOR_FD: 'SAVINGS'
});

export interface AccountRef {
  space: IdSpace;
  id: number;
}

/** A balance component: principal, interest, fee, penalty, overpayment (a loan); ledger, accrued (a deposit). */
export interface BalanceComponent {
  name: string;
  /** May the component go below zero (an overdraft line, say)? Default no. */
  allowNegative?: boolean;
}

export interface StatusTransition {
  /** Statuses the transition starts from. */
  from: readonly number[];
  to: number;
  /** Sets the account's activation date (on the transition's date). */
  activates?: boolean;
  /** Sets the account's closing date. */
  closes?: boolean;
  /** Clears the activation date: the move undoes activation (a loan's undo disbursal). */
  undoesActivation?: boolean;
  /** Clears the closing date: the account reopens (a reversal on a closed loan). */
  reopens?: boolean;
  /** Fineract's code when the transition is refused; defaults to `error.msg.<resource>.<name>.not.allowed`. */
  refusal?: string;
}

/** Fineract's status codes for the kind (loan 100..700, savings 100..800) and the moves between them. */
export interface StatusMachine {
  /** The status of a new account (100, submitted and pending approval, for every Fineract kind). */
  initial: number;
  transitions: Readonly<Record<string, StatusTransition>>;
}

/**
 * Which ledger lines make up the account's statement: lines carrying the account's dimension (loan or
 * savings id) on these roles, read in the `normal` direction. Their total equals the sum of `components`
 * (the reconciliation the COB checks).
 */
export interface StatementSpec {
  roles: readonly string[];
  normal: 'DEBIT' | 'CREDIT';
  components: readonly string[];
}

export interface Account<Terms = unknown> {
  ref: AccountRef;
  kind: AccountKind;
  accountNo: string;
  externalId?: string;
  clientId: number;
  officeId: number;
  productId: number;
  productVersion?: number;
  currency: string;
  status: number;
  statusDate: string;
  submittedOn: string;
  activatedOn?: string;
  closedOn?: string;
  terms: Terms;
  version: number;
}

/**
 * Something that happened to an account, as the owning capability describes it to the kernel
 * (`applyEvent`): the kernel moves the balance components, changes the status and posts what the engine
 * says, in one transaction.
 */
export interface AccountEvent {
  /** The engine's event name, e.g. DISBURSEMENT, REPAYMENT, DEPOSIT. */
  type: string;
  valueDate: string;
  /** What caused it, e.g. `{ type: 'LOAN_TRANSACTION', id: 42 }`. */
  source: { type: string; id: number };
  /** Signed changes to balance components. */
  movements?: Readonly<Record<string, Money>>;
  /** A status transition (a name in the engine's machine) taken on `valueDate`. */
  transition?: string;
  paymentTypeId?: number;
  /** Engine-specific details (charge ids, the amount by part, ...). */
  data?: Readonly<Record<string, unknown>>;
}

/** A posting as an engine describes it; the kernel adds the account, product, office, currency and source. */
export type EnginePosting = Pick<PostingRequest, 'event' | 'accountingRule' | 'parts'> &
  Partial<Pick<PostingRequest, 'paymentTypeId' | 'valueDate' | 'comments' | 'transactionRef'>>;

export interface EngineContext<Terms> {
  account: Account<Terms>;
  /** Balance components after any movements the kernel has applied so far. */
  balances: ReadonlyMap<string, Money>;
  /** The account's installments, for kinds with a schedule (loans, recurring deposits), in due-date order. */
  installments?: readonly Installment[];
}

export interface ScheduleContext<Terms> extends EngineContext<Terms> {
  /** The date the schedule starts from (expected disbursement, deposit date, ...). */
  startDate: string;
}

export interface Installment {
  number: number;
  /** The period the installment covers: (fromDate, dueDate]. */
  fromDate: string;
  dueDate: string;
  /** What falls due, by balance component. */
  components: Readonly<Record<string, Money>>;
  /** What has been paid (or waived, or written off) against it so far, by component. Absent means nothing. */
  paid?: Readonly<Record<string, Money>>;
}

export interface AccrualContext<Terms> extends EngineContext<Terms> {
  /** Accrue for (from, to]: the day after the last accrual through `to`. */
  from: string;
  to: string;
}

/** What an accrual run should apply; nothing to accrue is `{}`. Interest comes from InterestMath, never the engine itself. */
export interface AccrualResult {
  event?: AccountEvent;
}

export interface AllocationContext<Terms> extends EngineContext<Terms> {
  amount: Money;
  valueDate: string;
}

/** An amount split by balance component (a repayment over principal, interest, fees and penalties). */
export interface Allocation {
  parts: Readonly<Record<string, Money>>;
  /** The same amount split by installment, for kinds with a schedule. */
  installments?: readonly { number: number; parts: Readonly<Record<string, Money>> }[];
}

export interface ClassificationContext<Terms> extends EngineContext<Terms> {
  asOf: string;
}

export interface Classification {
  code: string;
  daysPastDue?: number;
}

export interface ProductEngine<Terms = unknown> {
  readonly kind: AccountKind;
  /** Fineract's resource name for error codes: `loan`, `savingsaccount`, `fixeddepositaccount`, ... */
  readonly resource: string;
  /** Throws (a command error) when the terms are not acceptable. */
  validateTerms(terms: Terms): void;
  /** The account's balance components, all opening at zero. */
  openingComponents(terms: Terms): readonly BalanceComponent[];
  readonly statusTransitions: StatusMachine;
  readonly statement: StatementSpec;
  /**
   * The component holds reserve, and the available balance is read from: available = component − active
   * holds − floor. A debit movement on it may not take the available balance below zero (FR-SAV-06). Omit
   * if the kind takes no holds. A hold itself may exceed the available balance (a court lien): an engine's
   * command refuses one its rules do not allow before calling `placeHold`.
   */
  readonly holds?: {
    component: string;
    /**
     * What the component keeps beyond the holds, from the account's terms: a minimum balance (positive), or
     * minus an overdraft limit (negative; the component must then `allowNegative`). Default zero.
     */
    floor?(account: Account<Terms>): Money;
  };
  schedule?(ctx: ScheduleContext<Terms>): Installment[];
  accrue(ctx: AccrualContext<Terms>): AccrualResult;
  allocate?(ctx: AllocationContext<Terms>): Allocation;
  postingRequests(account: Account<Terms>, event: AccountEvent): EnginePosting[];
  classify?(ctx: ClassificationContext<Terms>): Classification;
}

/** Engines by kind. The application registers each kind's engine once (its capability's register.ts). */
export class EngineRegistry {
  private readonly engines = new Map<AccountKind, ProductEngine<never>>();

  register<T>(engine: ProductEngine<T>): this {
    if (!ACCOUNT_KINDS.includes(engine.kind)) throw new Error(`Unknown account kind ${String(engine.kind)}`);
    if (this.engines.has(engine.kind)) throw new Error(`A product engine for ${engine.kind} accounts is already registered`);
    const machine = engine.statusTransitions;
    if (!Number.isInteger(machine.initial) || machine.initial <= 0) throw new Error(`${engine.kind}: the initial status must be a Fineract status code`);
    for (const [name, t] of Object.entries(machine.transitions)) {
      if (!/^[A-Za-z][A-Za-z_]*$/.test(name)) throw new Error(`${engine.kind}: transition name "${name}" is not a word`);
      if (t.from.length === 0) throw new Error(`${engine.kind}: transition ${name} starts from no status`);
      if ((t.activates && t.undoesActivation) || (t.closes && t.reopens)) throw new Error(`${engine.kind}: transition ${name} both sets and clears a date`);
    }
    if (engine.statement.roles.length === 0 || engine.statement.components.length === 0) {
      throw new Error(`${engine.kind}: the statement needs roles and components`);
    }
    this.engines.set(engine.kind, engine as ProductEngine<never>);
    return this;
  }

  /** For tests: forget a kind's engine. */
  unregister(kind: AccountKind): void {
    this.engines.delete(kind);
  }

  has(kind: AccountKind): boolean {
    return this.engines.has(kind);
  }

  get<T = unknown>(kind: AccountKind): ProductEngine<T> {
    const engine = this.engines.get(kind);
    if (!engine) throw new Error(`No product engine is registered for ${kind} accounts`);
    return engine as unknown as ProductEngine<T>;
  }
}

export const productEngines = new EngineRegistry();
