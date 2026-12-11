/**
 * The ProductEngine conformance suite (G3 "kernel API frozen"; ADR-011 decision 3).
 *
 * Every engine on the account kernel passes it: lending's LoanEngine now, the deposit engines (CASA,
 * commitment, term deposit, investor FD) when squad 2 builds them. Call `describeEngineConformance` from a
 * test file with the engine and a few representative accounts; it checks what the kernel relies on and
 * cannot check at run time:
 *
 * - the declaration: it registers; components are unique; the statement and the held component name
 *   declared components; every status a transition starts from can be reached from the initial status;
 * - purity: hooks never change what they are handed (inputs are frozen) and answer the same twice;
 * - terms: accepted terms validate, refused ones throw;
 * - postings: known parts, in the account's currency, never negative, under a real accounting rule;
 * - allocation: the parts add up to the amount, none negative, and the installments' shares to the parts;
 * - accrual: an empty period accrues nothing; an event is dated in its period, in the account's currency;
 * - schedule: installments numbered 1..n, contiguous periods in date order, components declared, none negative;
 * - floor: in the account's currency, and below zero only on a component that may go negative.
 */

import { expect } from 'chai';
import {
  EngineRegistry,
  type Account,
  type AccountEvent,
  type BalanceComponent,
  type EngineContext,
  type Installment,
  type ProductEngine
} from '../../../../src/kernel/account/contract.js';
import { POSTING_PARTS } from '../../../../src/kernel/accounting/contract.js';
import { Money } from '../../../../src/platform/money/index.js';

const ACCOUNTING_RULES = ['NONE', 'CASH', 'ACCRUAL_PERIODIC', 'ACCRUAL_UPFRONT'];

/** An account in a representative state, and what to ask the engine about it. */
export interface EngineScenario<Terms> {
  name: string;
  account: Account<Terms>;
  balances: Readonly<Record<string, Money>>;
  installments?: readonly Installment[];
  /** Events the engine posts for (`postingRequests`). */
  events?: readonly AccountEvent[];
  /** Amounts to allocate (engines with `allocate`). */
  allocations?: readonly { amount: Money; valueDate: string }[];
  /** Periods to accrue, (from, to]. */
  accruals?: readonly { from: string; to: string }[];
  /** Start dates to schedule from (engines with `schedule`). */
  scheduleFrom?: readonly string[];
  /** Dates to classify on (engines with `classify`). */
  classifyOn?: readonly string[];
}

export interface EngineConformance<Terms> {
  engine: ProductEngine<Terms>;
  validTerms: readonly Terms[];
  invalidTerms: readonly unknown[];
  scenarios: readonly EngineScenario<Terms>[];
}

/** Freeze a value and everything it holds; Maps refuse changes too. */
function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (value instanceof Map) {
    for (const [k, v] of value) {
      deepFreeze(k, seen);
      deepFreeze(v, seen);
    }
    const refuse = () => {
      throw new TypeError('An engine changed a map it was handed');
    };
    Object.assign(value, { set: refuse, delete: refuse, clear: refuse });
  } else {
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<string | symbol, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

/** A comparable form: Money as its amount and currency, maps and objects with sorted keys. */
function canonical(value: unknown): unknown {
  if (value instanceof Money) return `${value.toDb()} ${value.currency.code}`;
  if (value instanceof Map) return [...value.entries()].map(([k, v]) => [canonical(k), canonical(v)]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])])
    );
  }
  return value;
}

/** Call a hook twice on frozen inputs: it must not change them, and must answer the same. */
function pure<R>(call: () => R): R {
  const first = call();
  expect(canonical(call()), 'the same inputs give the same answer').to.deep.equal(canonical(first));
  return first;
}

const zero = (currency: string) => Money.zero(currency);

export function describeEngineConformance<Terms>(suite: EngineConformance<Terms>): void {
  const { engine } = suite;
  const componentsOf = (terms: Terms): BalanceComponent[] => [...engine.openingComponents(deepFreeze(terms))];
  const contextOf = (s: EngineScenario<Terms>): EngineContext<Terms> =>
    deepFreeze({
      account: s.account,
      balances: new Map(Object.entries(s.balances)),
      ...(s.installments ? { installments: s.installments } : {})
    });

  describe(`ProductEngine conformance: ${engine.kind} (${engine.resource})`, function () {
    it('declares itself soundly', function () {
      expect(() => new EngineRegistry().register(engine)).to.not.throw();
      expect(engine.resource).to.match(/^[a-z]+$/);
      const { initial, transitions } = engine.statusTransitions;
      const reachable = new Set([initial]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const t of Object.values(transitions)) {
          if (t.from.some((s) => reachable.has(s)) && !reachable.has(t.to)) {
            reachable.add(t.to);
            grew = true;
          }
        }
      }
      for (const [name, t] of Object.entries(transitions)) {
        expect(
          t.from.filter((s) => !reachable.has(s)),
          `transition ${name} starts from statuses the account can never be in`
        ).to.deep.equal([]);
      }
      for (const terms of suite.validTerms) {
        const names = componentsOf(terms).map((c) => c.name);
        expect(new Set(names).size, 'component names are unique').to.equal(names.length);
        expect(names, 'the statement names declared components').to.include.members([...engine.statement.components]);
        if (engine.holds) expect(names, 'the held component is declared').to.include(engine.holds.component);
      }
    });

    it('validates terms: accepts the valid, refuses the invalid', function () {
      expect(suite.validTerms, 'at least one valid terms sample').to.not.be.empty;
      for (const terms of suite.validTerms) expect(() => pure(() => engine.validateTerms(deepFreeze(terms)))).to.not.throw();
      for (const terms of suite.invalidTerms) expect(() => engine.validateTerms(deepFreeze(terms) as Terms), JSON.stringify(terms)).to.throw();
    });

    for (const s of suite.scenarios) {
      describe(s.name, function () {
        const declared = () => new Map(componentsOf(s.account.terms).map((c) => [c.name, c]));

        it('posts known parts, in the account\'s currency, never negative', function () {
          for (const event of s.events ?? []) {
            const postings = pure(() => engine.postingRequests(deepFreeze(s.account), deepFreeze(event)));
            for (const p of postings) {
              expect(p.event, event.type).to.match(/^[A-Z][A-Z_]*$/);
              expect(ACCOUNTING_RULES, event.type).to.include(p.accountingRule);
              for (const part of p.parts) {
                expect(POSTING_PARTS, event.type).to.include(part.part);
                expect(part.amount.currency.code, event.type).to.equal(s.account.currency);
                expect(part.amount.isNegative(), `${event.type} ${part.part} is negative`).to.equal(false);
              }
            }
          }
        });

        if (engine.allocate) it('allocates exactly the amount', function () {
          for (const { amount, valueDate } of s.allocations ?? []) {
            const allocation = pure(() => engine.allocate!({ ...contextOf(s), amount, valueDate }));
            const parts = Object.values(allocation.parts);
            expect(parts.every((m) => !m.isNegative()), 'no part is negative').to.equal(true);
            expect(Money.sum(parts, s.account.currency).equals(amount), `the parts of ${amount.toDb()} add up to it`).to.equal(true);
            const known = declared();
            for (const name of Object.keys(allocation.parts)) expect(known.has(name), `${name} is a declared component`).to.equal(true);
            if (allocation.installments) {
              for (const [name, total] of Object.entries(allocation.parts)) {
                const shares = allocation.installments.map((i) => i.parts[name] ?? zero(s.account.currency));
                const inInstallments = Money.sum(shares, s.account.currency);
                // A part no installment carries (an overpayment) is held on the account.
                if (!inInstallments.isZero()) expect(inInstallments.equals(total), `installments' ${name} adds up to the part`).to.equal(true);
              }
            }
          }
        });

        it('accrues nothing for an empty period, and dates what it accrues in its period', function () {
          const accrue = (from: string, to: string) => pure(() => engine.accrue({ ...contextOf(s), from, to }));
          const { event: none } = accrue(s.account.submittedOn, s.account.submittedOn);
          expect(Object.values(none?.movements ?? {}).every((m) => m.isZero()), 'an empty period accrues nothing').to.equal(true);
          for (const { from, to } of s.accruals ?? []) {
            const { event } = accrue(from, to);
            if (!event) continue;
            expect(event.valueDate > from && event.valueDate <= to, `accrual dated ${event.valueDate} in (${from}, ${to}]`).to.equal(true);
            const known = declared();
            for (const [name, m] of Object.entries(event.movements ?? {})) {
              expect(known.has(name), `${name} is a declared component`).to.equal(true);
              expect(m.currency.code).to.equal(s.account.currency);
            }
          }
        });

        if (engine.schedule) it('schedules contiguous, numbered installments of declared components', function () {
          for (const startDate of s.scheduleFrom ?? []) {
            const installments = pure(() => engine.schedule!({ ...contextOf(s), startDate }));
            expect(installments, 'a schedule has installments').to.not.be.empty;
            expect(installments[0]!.fromDate).to.equal(startDate);
            const known = declared();
            installments.forEach((i, n) => {
              expect(i.number).to.equal(n + 1);
              expect(i.fromDate < i.dueDate, `installment ${i.number} covers a period`).to.equal(true);
              if (n > 0) expect(i.fromDate, `installment ${i.number} starts where the last ended`).to.equal(installments[n - 1]!.dueDate);
              for (const [name, m] of Object.entries(i.components)) {
                expect(known.has(name), `${name} is a declared component`).to.equal(true);
                expect(m.isNegative(), `installment ${i.number} ${name} is negative`).to.equal(false);
                expect(m.currency.code).to.equal(s.account.currency);
              }
            });
          }
        });

        if (engine.classify) it('classifies with a code and whole days past due', function () {
          for (const asOf of s.classifyOn ?? []) {
            const c = pure(() => engine.classify!({ ...contextOf(s), asOf }));
            expect(c.code).to.be.a('string').and.not.equal('');
            if (c.daysPastDue !== undefined) expect(Number.isInteger(c.daysPastDue) && c.daysPastDue >= 0).to.equal(true);
          }
        });

        if (engine.holds?.floor) it('keeps a floor in the account\'s currency, below zero only where the component may go negative', function () {
          const floor = pure(() => engine.holds!.floor!(deepFreeze(s.account)));
          expect(floor.currency.code).to.equal(s.account.currency);
          if (floor.isNegative()) expect(declared().get(engine.holds!.component)?.allowNegative, 'a negative floor needs allowNegative').to.equal(true);
        });
      });
    }
  });
}
