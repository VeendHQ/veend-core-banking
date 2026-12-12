/**
 * The Credit risk capability's published surface (ADR-011; boundaries/contracts-only): the classification
 * engine for loans (and, with deposits, overdrafts), and loan-loss provisioning
 * (05-modules/writeoff-provisioning.md).
 *
 * - Importing this module registers the provisioning commands with the command bus and the classification
 *   engine's COB steps (register.ts).
 * - `read*` functions are for code outside a command (API GET routes): each opens a tenant transaction
 *   under the risk role, which sees the risk and kernel schemas only (S11); other capabilities' data comes
 *   through the kernel's exposure sources.
 * - The pure provisioning calculation, for the property tests.
 */

import './register.js';
import { capabilityReader } from '../../platform/tx/index.js';
import type { AccountKind } from '../../kernel/account/contract.js';
import {
  accountHistory,
  classTotals,
  latestSnapshot,
  listClasses,
  type ClassificationClass,
  type ClassTotal,
  type SnapshotRow
} from './classification/store.js';
import {
  findCategory,
  findCriteria,
  findEntry,
  listCategories,
  listCriteria,
  listEntries,
  loanProductNames,
  queryLines,
  type LineQuery,
  type ProvisionCategory,
  type ProvisioningCriteria,
  type ProvisioningEntry,
  type StoredLine
} from './provisioning/store.js';

export { RISK_COMMANDS } from './register.js';
export { SNAPSHOT_RETENTION_DAYS as CLASSIFICATION_RETENTION_DAYS, type ClassificationClass, type ClassTotal, type SnapshotRow } from './classification/store.js';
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

const riskRead = capabilityReader('risk');

// ------------------------------------------------------------------------------------ classification

/** The classes (provision categories with a days-past-due range), by range. */
export const readClassificationClasses = (tenantKey: string): Promise<ClassificationClass[]> => riskRead(tenantKey, listClasses);

/** The latest complete classification snapshot's COB date, on or before `onOrBefore` when given. */
export const readLatestClassification = (tenantKey: string, onOrBefore?: string): Promise<string | undefined> =>
  riskRead(tenantKey, (tx) => latestSnapshot(tx, onOrBefore));

/** A snapshot's totals by class and currency (the Loan Classification report; CBN 761's buckets, BR-REG-09). */
export const readClassTotals = (tenantKey: string, cobDate: string, filter: { officeIds?: readonly number[]; kind?: AccountKind } = {}): Promise<ClassTotal[]> =>
  riskRead(tenantKey, (tx) => classTotals(tx, cobDate, filter));

/** An account's classification in each kept snapshot, newest first. */
export const readClassificationHistory = (tenantKey: string, kind: AccountKind, accountId: number): Promise<SnapshotRow[]> =>
  riskRead(tenantKey, (tx) => accountHistory(tx, kind, accountId));

// --------------------------------------------------------------------------------------- provisioning

export const readProvisionCategories = (tenantKey: string): Promise<ProvisionCategory[]> => riskRead(tenantKey, listCategories);

export const readProvisionCategory = (tenantKey: string, id: number): Promise<ProvisionCategory | undefined> => riskRead(tenantKey, (tx) => findCategory(tx, id));

export const readProvisioningCriteriaList = (tenantKey: string): Promise<ProvisioningCriteria[]> => riskRead(tenantKey, listCriteria);

export const readProvisioningCriteria = (tenantKey: string, id: number): Promise<ProvisioningCriteria | undefined> =>
  riskRead(tenantKey, (tx) => findCriteria(tx, id));

/** The provisioning criteria template: every category, and the loan products not yet in a criteria. */
export const readProvisioningTemplate = (tenantKey: string): Promise<{ categories: ProvisionCategory[]; products: { id: number; name: string }[] }> =>
  riskRead(tenantKey, async (tx) => {
    const mapped = new Set((await listCriteria(tx)).flatMap((c) => c.products.map((p) => p.id)));
    const products = [...(await loanProductNames()).entries()].filter(([id]) => !mapped.has(id)).map(([id, name]) => ({ id, name }));
    return { categories: await listCategories(tx), products };
  });

export const readProvisioningEntries = (tenantKey: string, page: { offset: number; limit: number }): Promise<{ total: number; items: ProvisioningEntry[] }> =>
  riskRead(tenantKey, (tx) => listEntries(tx, page));

export const readProvisioningEntry = (tenantKey: string, id: number): Promise<ProvisioningEntry | undefined> => riskRead(tenantKey, (tx) => findEntry(tx, id));

export const readProvisioningLines = (tenantKey: string, query: LineQuery): Promise<{ total: number; items: StoredLine[] }> =>
  riskRead(tenantKey, (tx) => queryLines(tx, query));
