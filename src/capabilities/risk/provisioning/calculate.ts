/**
 * The provisioning calculation (05-modules/writeoff-provisioning.md FR-WO-06, BR-WO-04/04a/05): pure, so
 * the run command and the property tests share it.
 *
 * - Each active loan whose product is in a criteria takes the provision of its class in the classification
 *   snapshot of the run date (ADR-011: the classification engine is the only one that classes a loan; a
 *   criteria's definitions repeat the classes' days-past-due ranges, which the commands check). A loan in a
 *   class its criteria does not define is not provisioned, as a loan in no range is not in Fineract.
 * - Its exposure is the criteria's basis (BR-WO-04a [Extension]): outstanding principal (the default),
 *   total outstanding (principal, interest, fees and penalties: Fineract's `total_outstanding_derived`),
 *   or the past-due amount only.
 * - Loans are summed per office, currency, product, category and pair of GL accounts; the required
 *   allowance of a line is its exposure times the category's percentage, rounded half-even to the
 *   currency [A version: Fineract rounds each loan's amount to the currency, then sums them].
 * - Each line is set against the previous posted run's line with the same key: the delta is what posting
 *   books (FR-WO-06). A key only the previous run had becomes a line with nothing required, so its whole
 *   allowance is released; the sum of a key's posted deltas is therefore always its latest allowance.
 *
 * Written-off loans are not active and carry no provision (BR-WO-05): the positions hold active loans only.
 */

import { Dec, Money } from '../../../platform/money/index.js';

export const EXPOSURE_BASES = ['TOTAL_OUTSTANDING_PRINCIPAL', 'TOTAL_OUTSTANDING', 'PAST_DUE_ONLY'] as const;
export type ExposureBasis = (typeof EXPOSURE_BASES)[number];

export interface ProvisioningDefinition {
  categoryId: number;
  /** Inclusive days-past-due range. */
  minAge: number;
  maxAge: number;
  /** Percent, as a decimal string (`'20'`, `'0.5'`). */
  percentage: string;
  liabilityAccountId: number;
  expenseAccountId: number;
}

export interface CriteriaTerms {
  criteriaId: number;
  exposureBasis: ExposureBasis;
  definitions: readonly ProvisioningDefinition[];
}

/**
 * Active loans at the run date with the same office, currency, product, class and days past due (the run
 * reads them grouped, so a run over a million loans holds thousands of rows, not a million).
 */
export interface LoanPosition {
  loanCount: number;
  officeId: number;
  currency: string;
  productId: number;
  /** The class (a provision category) from the classification snapshot. */
  categoryId: number;
  daysPastDue: number;
  principalOutstanding: Money;
  totalOutstanding: Money;
  pastDue: Money;
}

export interface LineKey {
  officeId: number;
  currency: string;
  productId: number;
  categoryId: number;
  liabilityAccountId: number;
  expenseAccountId: number;
}

export interface ProvisionLine extends LineKey {
  /** Undefined on a release line (no loan of this run has the key). */
  criteriaId?: number;
  exposureBasis: ExposureBasis;
  percentage: string;
  loanCount: number;
  /** The most days past due among the line's loans. */
  overdueDays: number;
  exposure: Money;
  reserved: Money;
  previous: Money;
  /** reserved − previous: positive books more allowance, negative releases it. */
  delta: Money;
}

/** A previous posted run's line, as the next run's delta is taken against. */
export interface PreviousLine extends LineKey {
  exposureBasis: ExposureBasis;
  percentage: string;
  reserved: Money;
}

export const lineKey = (k: LineKey): string =>
  `${k.officeId}|${k.currency}|${k.productId}|${k.categoryId}|${k.liabilityAccountId}|${k.expenseAccountId}`;

/** The criteria's definition for a class; a criteria defines each category at most once. */
export function definitionFor(definitions: readonly ProvisioningDefinition[], categoryId: number): ProvisioningDefinition | undefined {
  return definitions.find((d) => d.categoryId === categoryId);
}

/** Whether two inclusive ranges share a day (Fineract's ProvisioningCriteriaDefinition.isOverlapping). */
export const rangesOverlap = (a: { minAge: number; maxAge: number }, b: { minAge: number; maxAge: number }): boolean =>
  a.minAge <= b.maxAge && b.minAge <= a.maxAge;

export function exposureOf(position: LoanPosition, basis: ExposureBasis): Money {
  switch (basis) {
    case 'TOTAL_OUTSTANDING_PRINCIPAL':
      return position.principalOutstanding;
    case 'TOTAL_OUTSTANDING':
      return position.totalOutstanding;
    case 'PAST_DUE_ONLY':
      return position.pastDue;
  }
}

export const reservedFor = (exposure: Money, percentage: string): Money =>
  exposure.times(new Dec(percentage).dividedBy(100)).round('HALF_EVEN');

/**
 * This run's own lines: the positions summed per key, with nothing previous yet. Positions of products in
 * no criteria, or of a class their criteria does not define, are left out.
 */
export function classifyPositions(positions: Iterable<LoanPosition>, criteriaByProduct: ReadonlyMap<number, CriteriaTerms>): ProvisionLine[] {
  interface Acc {
    key: LineKey;
    criteria: CriteriaTerms;
    definition: ProvisioningDefinition;
    loanCount: number;
    overdueDays: number;
    exposure: Money;
  }
  const lines = new Map<string, Acc>();
  for (const p of positions) {
    const criteria = criteriaByProduct.get(p.productId);
    if (!criteria) continue;
    const definition = definitionFor(criteria.definitions, p.categoryId);
    if (!definition) continue;
    const key: LineKey = {
      officeId: p.officeId,
      currency: p.currency,
      productId: p.productId,
      categoryId: definition.categoryId,
      liabilityAccountId: definition.liabilityAccountId,
      expenseAccountId: definition.expenseAccountId
    };
    const k = lineKey(key);
    const exposure = exposureOf(p, criteria.exposureBasis);
    const acc = lines.get(k);
    if (acc) {
      acc.loanCount += p.loanCount;
      acc.overdueDays = Math.max(acc.overdueDays, p.daysPastDue);
      acc.exposure = acc.exposure.plus(exposure);
    } else {
      lines.set(k, { key, criteria, definition, loanCount: p.loanCount, overdueDays: p.daysPastDue, exposure });
    }
  }
  return [...lines.values()].map((acc) => {
    const reserved = reservedFor(acc.exposure, acc.definition.percentage);
    const zero = Money.zero(acc.key.currency);
    return {
      ...acc.key,
      criteriaId: acc.criteria.criteriaId,
      exposureBasis: acc.criteria.exposureBasis,
      percentage: acc.definition.percentage,
      loanCount: acc.loanCount,
      overdueDays: acc.overdueDays,
      exposure: acc.exposure,
      reserved,
      previous: zero,
      delta: reserved
    };
  });
}

/**
 * A run's own lines (`loanCount` > 0) set against the previous posted run: each line's previous figure and
 * delta, then a release line for each previous key the run has not. Lines with nothing required and
 * nothing previous are left out. Ordered by office, currency, product, category, accounts.
 */
export function againstPrevious(own: readonly ProvisionLine[], previous: readonly PreviousLine[]): ProvisionLine[] {
  const before = new Map(previous.map((l) => [lineKey(l), l]));
  const keys = new Set<string>();
  const out: ProvisionLine[] = [];
  for (const line of own) {
    if (line.loanCount === 0) continue;
    const k = lineKey(line);
    keys.add(k);
    const prior = before.get(k)?.reserved ?? Money.zero(line.currency);
    if (line.reserved.isZero() && prior.isZero() && line.exposure.isZero()) continue;
    out.push({ ...line, previous: prior, delta: line.reserved.minus(prior) });
  }
  for (const [k, prior] of before) {
    if (keys.has(k) || prior.reserved.isZero()) continue;
    const zero = Money.zero(prior.currency);
    out.push({
      officeId: prior.officeId,
      currency: prior.currency,
      productId: prior.productId,
      categoryId: prior.categoryId,
      liabilityAccountId: prior.liabilityAccountId,
      expenseAccountId: prior.expenseAccountId,
      exposureBasis: prior.exposureBasis,
      percentage: prior.percentage,
      loanCount: 0,
      overdueDays: 0,
      exposure: zero,
      reserved: zero,
      previous: prior.reserved,
      delta: prior.reserved.negated()
    });
  }
  return out.sort(compareLines);
}

/** The run's lines: `classifyPositions`, then `againstPrevious`. */
export function provisionLines(
  positions: Iterable<LoanPosition>,
  criteriaByProduct: ReadonlyMap<number, CriteriaTerms>,
  previous: readonly PreviousLine[]
): ProvisionLine[] {
  return againstPrevious(classifyPositions(positions, criteriaByProduct), previous);
}

function compareLines(a: LineKey, b: LineKey): number {
  return (
    a.officeId - b.officeId ||
    a.currency.localeCompare(b.currency) ||
    a.productId - b.productId ||
    a.categoryId - b.categoryId ||
    a.liabilityAccountId - b.liabilityAccountId ||
    a.expenseAccountId - b.expenseAccountId
  );
}
