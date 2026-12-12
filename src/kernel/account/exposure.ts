/**
 * Credit exposures (ADR-011: one classification engine for loans and overdrafts, owned by Credit risk).
 *
 * The capability that owns an account kind registers an exposure source here: how to read one account's
 * days past due and outstanding amounts as of a date, and which products the kind has. Credit risk's
 * classification engine reads every kind through `readExposure` and `readExposureProducts`, each under the
 * source's own database role, so it never reads another capability's tables and the owners never compute a
 * classification themselves. Lending registers LOAN; deposits will register CASA overdrafts (FR-WO-10).
 */

import type { Money } from '../../platform/money/index.js';
import { withCapability, type TxHandle } from '../../platform/tx/index.js';
import type { Capability } from '../../platform/tenancy/capabilities.js';
import type { AccountKind } from './engine.js';

/** One account's credit exposure as of a date. */
export interface Exposure {
  kind: AccountKind;
  accountId: number;
  productId: number;
  officeId: number;
  currency: string;
  /** The date less the oldest overdue amount's due date; 0 when nothing is overdue. */
  daysPastDue: number;
  principalOutstanding: Money;
  /** Principal, interest, fees and penalties outstanding. */
  totalOutstanding: Money;
  /** What is overdue, all components. */
  pastDue: Money;
  /** Non-performing (interest in suspense). */
  npa: boolean;
}

export interface ExposureProduct {
  id: number;
  name: string;
}

export interface ExposureSource {
  kind: AccountKind;
  /** The owning capability: both reads run under its role. */
  capability: Capability;
  /** The account's exposure as of `asOf`; undefined when it carries none (not active, not disbursed). */
  read(tx: TxHandle, accountId: number, asOf: string): Promise<Exposure | undefined>;
  /** The kind's products, for names and checks. */
  products(tx: TxHandle): Promise<ExposureProduct[]>;
}

const sources = new Map<AccountKind, ExposureSource>();

/** Register a kind's exposure source (once; the owning capability does it when its module loads). */
export function registerExposureSource(source: ExposureSource): void {
  if (!sources.has(source.kind)) sources.set(source.kind, source);
}

function sourceFor(kind: AccountKind): ExposureSource {
  const source = sources.get(kind);
  if (!source) throw new Error(`No exposure source is registered for ${kind}`);
  return source;
}

/** The kinds with an exposure source. */
export function exposureKinds(): AccountKind[] {
  return [...sources.keys()];
}

/** One account's exposure as of `asOf`, read under its owner's role (inside a tenant transaction). */
export function readExposure(kind: AccountKind, accountId: number, asOf: string): Promise<Exposure | undefined> {
  const source = sourceFor(kind);
  return withCapability(source.capability, (scoped) => source.read(scoped, accountId, asOf));
}

/** A kind's products, read under its owner's role (inside a tenant transaction). */
export function readExposureProducts(kind: AccountKind): Promise<ExposureProduct[]> {
  const source = sourceFor(kind);
  return withCapability(source.capability, (scoped) => source.products(scoped));
}
