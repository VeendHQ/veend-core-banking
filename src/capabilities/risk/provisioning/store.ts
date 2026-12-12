/**
 * Provisioning categories, criteria and runs (tables from capability/lending/0012_provisioning.sql, moved
 * to Credit risk by capability/risk/0001_classification.sql). A run's loans are the classification
 * snapshot's (classification/store.ts): each loan's class and exposures as of the run date, never
 * recomputed here. Loan product names come from lending through the kernel (`readExposureProducts`).
 */

import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../../platform/commands/errors.js';
import { Money } from '../../../platform/money/index.js';
import type { BindValue, TxHandle } from '../../../platform/tx/index.js';
import { readExposureProducts } from '../../../kernel/account/contract.js';
import { snapshotComplete } from '../classification/store.js';
import type { CriteriaTerms, ExposureBasis, LoanPosition, PreviousLine, ProvisionLine } from './calculate.js';

export interface ProvisionCategory {
  id: number;
  name: string;
  description?: string;
  /** [Extension] A classification class's inclusive days-past-due range (classification/store.ts). */
  classRange?: { minDaysPastDue: number; maxDaysPastDue: number };
}

export interface CriteriaDefinition {
  id: number;
  categoryId: number;
  categoryName: string;
  minAge: number;
  maxAge: number;
  /** Percent, a plain decimal string. */
  percentage: string;
  liabilityAccount: { id: number; glCode: string; name: string };
  expenseAccount: { id: number; glCode: string; name: string };
}

export interface ProvisioningCriteria {
  id: number;
  name: string;
  exposureBasis: ExposureBasis;
  createdBy: string;
  /** By category id. */
  definitions: CriteriaDefinition[];
  /** By id. */
  products: { id: number; name: string }[];
}

export type EntryStatus = 'DRAFT' | 'POSTED';

export interface ProvisioningEntry {
  id: number;
  runDate: string;
  status: EntryStatus;
  source: 'SNAPSHOT' | 'LIVE';
  previousEntryId?: number;
  createdBy: string;
  createdById?: number;
  modifiedBy?: string;
  modifiedById?: number;
  postedBy?: string;
  postedOn?: string;
  /** The sum of the run's required allowance over its lines (Fineract's `reservedAmount`), by currency. */
  reserved: { currency: string; amount: string }[];
}

/** A stored line with the names the API shows. */
export interface StoredLine extends ProvisionLine {
  entryId: number;
  officeName: string;
  productName: string;
  categoryName: string;
  liabilityAccount: { glCode: string; name: string };
  expenseAccount: { glCode: string; name: string };
  journalEntryId?: number;
}

// ------------------------------------------------------------------------------------------- errors

/** [V] ProvisioningCategoryNotFoundException. */
export const categoryNotFound = (id: number | string): EntityNotFoundError =>
  new EntityNotFoundError('error.msg.provisioning.id.invalid', `Provisioning Category with identifier ${id} does not exist`, id);

/** [V] ProvisioningCriteriaNotFoundException. */
export const criteriaNotFound = (id: number | string): EntityNotFoundError =>
  new EntityNotFoundError('error.msg.provisioning.criteria.id.invalid', `Provisioning Criteria with identifier ${id} does not exist`, id);

/** [V] ProvisioningEntryNotfoundException. */
export const entryNotFound = (id: number | string): EntityNotFoundError =>
  new EntityNotFoundError('error.msg.provisioningentry.id.invalid', `ProvisioningEntry with identifier ${id} does not exist`, id);

/** [V] The category-name unique key's PlatformDataIntegrityException. */
export const duplicateCategory = (name: string): DataIntegrityViolationError =>
  new DataIntegrityViolationError('error.msg.provisioning.duplicate.categoryname', `Provisioning Cateory with name \`${name}\` already exists`, 'category name', name);

/** [V] The criteria-name unique key's PlatformDataIntegrityException. */
export const duplicateCriteria = (name: string): DataIntegrityViolationError =>
  new DataIntegrityViolationError('error.msg.provisioning.duplicate.criterianame', `Provisioning Criteria with name \`${name}\` already exists`, 'criteria name', name);

/** [V] Products already in another criteria. */
export const productsInOtherCriteria = (ids: readonly number[]): DataIntegrityViolationError =>
  new DataIntegrityViolationError(
    'error.msg.provisioning.product.id(s).already.associated.existing.criteria',
    'The selected products already associated with another Provisioning Criteria',
    'loanProducts',
    ids.join(',')
  );

/** [V] ProvisioningCriteriaOverlappingDefinitionException (Fineract makes it a 404). */
export const definitionsOverlap = (): EntityNotFoundError =>
  new EntityNotFoundError('error.msg.provisioning.criteria.definitions.are.overlapping', 'Provisioning Criteria definitions are overlapping ');

/** [V] NoProvisioningCriteriaDefinitionFound (a 404). */
export const noCriteria = (): EntityNotFoundError =>
  new EntityNotFoundError('error.msg.no.provisioning.criteria.definitions.found', 'No Provisioning Criteria Definitions are found');

/** [V] ProvisioningEntryAlreadyCreatedException (a 404). */
export const entryExists = (id: number, date: string): EntityNotFoundError =>
  new EntityNotFoundError('error.msg.provisioningentry.already.exists.for.this.date', `Provisioning Entry already created for the date ${date} with id ${id}`, id, date);

/** [V] ProvisioningJournalEntriesCannotbeCreatedException (a 404): a run dated on or before the latest posted one. */
export const cannotPost = (latest: string, requested: string): EntityNotFoundError =>
  new EntityNotFoundError(
    'error.msg.provisioning.journalentries.cannot.be.created',
    `Provisioning Journal Entries already created on later date ${latest} than requested date ${requested}`,
    latest,
    requested
  );

/** [Extension] BR-WO-06: a posted run is corrected by the next run's delta, never rebuilt or posted again. */
export const alreadyPosted = (id: number): DomainRuleError =>
  new DomainRuleError('error.msg.provisioningentry.already.posted', `Provisioning Entry ${id} is posted; the next run's delta corrects it`, id);

/** [Extension] A run for a past date needs that date's COB snapshot (kept 31 days, and every month-end). */
export const noSnapshot = (date: string): DomainRuleError =>
  new DomainRuleError(
    'error.msg.provisioningentry.no.cob.snapshot.for.date',
    `There is no classification snapshot for ${date}: a run is for a date whose close of business has run and whose snapshot is kept`,
    date
  );

// --------------------------------------------------------------------------------------- categories

const DATE = (column: string, as = column.replace(/^\w+\./, '')) => `to_char(${column}, 'YYYY-MM-DD') AS ${as}`;

interface CategoryRow {
  id: string;
  name: string;
  description: string | null;
  min_days_past_due: number | null;
  max_days_past_due: number | null;
}

const category = (r: CategoryRow): ProvisionCategory => ({
  id: Number(r.id),
  name: r.name,
  ...(r.description !== null ? { description: r.description } : {}),
  ...(r.min_days_past_due !== null && r.max_days_past_due !== null ? { classRange: { minDaysPastDue: r.min_days_past_due, maxDaysPastDue: r.max_days_past_due } } : {})
});

const CATEGORY_COLUMNS = 'id, name, description, min_days_past_due, max_days_past_due';

export async function listCategories(tx: TxHandle): Promise<ProvisionCategory[]> {
  return (await tx.query<CategoryRow>(`SELECT ${CATEGORY_COLUMNS} FROM provision_category ORDER BY id`)).map(category);
}

export async function findCategory(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<ProvisionCategory | undefined> {
  const [row] = await tx.query<CategoryRow>(`SELECT ${CATEGORY_COLUMNS} FROM provision_category WHERE id = $1${options.lock ? ' FOR UPDATE' : ''}`, [id]);
  return row ? category(row) : undefined;
}

export async function categoryIdByName(tx: TxHandle, name: string): Promise<number | undefined> {
  const [row] = await tx.query<{ id: string }>('SELECT id FROM provision_category WHERE lower(name) = lower($1)', [name]);
  return row ? Number(row.id) : undefined;
}

// ----------------------------------------------------------------------------------------- criteria

interface DefinitionRow {
  id: string;
  criteria_id: string;
  category_id: string;
  category_name: string;
  min_age: number;
  max_age: number;
  provision_pct: string;
  liability_account_id: string;
  liability_code: string;
  liability_name: string;
  expense_account_id: string;
  expense_code: string;
  expense_name: string;
}

const plain = (value: string): string => (value.includes('.') ? value.replace(/\.?0+$/, '') : value);

const definition = (r: DefinitionRow): CriteriaDefinition => ({
  id: Number(r.id),
  categoryId: Number(r.category_id),
  categoryName: r.category_name,
  minAge: r.min_age,
  maxAge: r.max_age,
  percentage: plain(r.provision_pct),
  liabilityAccount: { id: Number(r.liability_account_id), glCode: r.liability_code, name: r.liability_name },
  expenseAccount: { id: Number(r.expense_account_id), glCode: r.expense_code, name: r.expense_name }
});

async function definitionsOf(tx: TxHandle, criteriaIds: readonly number[]): Promise<Map<number, CriteriaDefinition[]>> {
  const rows = await tx.query<DefinitionRow>(
    `SELECT d.id, d.criteria_id, d.category_id, c.name AS category_name, d.min_age, d.max_age, d.provision_pct,
            d.liability_account_id, la.gl_code AS liability_code, la.name AS liability_name,
            d.expense_account_id, ea.gl_code AS expense_code, ea.name AS expense_name
       FROM provisioning_criteria_definition d
       JOIN provision_category c ON c.id = d.category_id
       JOIN gl_account la ON la.id = d.liability_account_id
       JOIN gl_account ea ON ea.id = d.expense_account_id
      WHERE d.criteria_id = ANY($1::bigint[])
      ORDER BY d.criteria_id, d.category_id`,
    [criteriaIds.map(String)]
  );
  const out = new Map<number, CriteriaDefinition[]>();
  for (const r of rows) {
    const list = out.get(Number(r.criteria_id)) ?? [];
    list.push(definition(r));
    out.set(Number(r.criteria_id), list);
  }
  return out;
}

/** Loan product names by id, from lending through the kernel. */
export async function loanProductNames(): Promise<Map<number, string>> {
  return new Map((await readExposureProducts('LOAN')).map((p) => [p.id, p.name]));
}

async function productsOf(tx: TxHandle, criteriaIds: readonly number[]): Promise<Map<number, { id: number; name: string }[]>> {
  const rows = await tx.query<{ criteria_id: string; product_id: string }>(
    `SELECT criteria_id, product_id FROM provisioning_criteria_product WHERE criteria_id = ANY($1::bigint[]) ORDER BY criteria_id, product_id`,
    [criteriaIds.map(String)]
  );
  const names = rows.length > 0 ? await loanProductNames() : new Map<number, string>();
  const out = new Map<number, { id: number; name: string }[]>();
  for (const r of rows) {
    const list = out.get(Number(r.criteria_id)) ?? [];
    list.push({ id: Number(r.product_id), name: names.get(Number(r.product_id)) ?? '' });
    out.set(Number(r.criteria_id), list);
  }
  return out;
}

interface CriteriaRow {
  id: string;
  name: string;
  exposure_basis: ExposureBasis;
  created_by: string;
}

async function withDetail(tx: TxHandle, rows: readonly CriteriaRow[]): Promise<ProvisioningCriteria[]> {
  const ids = rows.map((r) => Number(r.id));
  const [definitions, products] = [await definitionsOf(tx, ids), await productsOf(tx, ids)];
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    exposureBasis: r.exposure_basis,
    createdBy: r.created_by,
    definitions: definitions.get(Number(r.id)) ?? [],
    products: products.get(Number(r.id)) ?? []
  }));
}

export async function listCriteria(tx: TxHandle): Promise<ProvisioningCriteria[]> {
  return withDetail(tx, await tx.query<CriteriaRow>('SELECT id, name, exposure_basis, created_by FROM provisioning_criteria ORDER BY id'));
}

export async function findCriteria(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<ProvisioningCriteria | undefined> {
  const rows = await tx.query<CriteriaRow>(`SELECT id, name, exposure_basis, created_by FROM provisioning_criteria WHERE id = $1${options.lock ? ' FOR UPDATE' : ''}`, [id]);
  return rows.length > 0 ? (await withDetail(tx, rows))[0] : undefined;
}

export async function criteriaIdByName(tx: TxHandle, name: string): Promise<number | undefined> {
  const [row] = await tx.query<{ id: string }>('SELECT id FROM provisioning_criteria WHERE lower(name) = lower($1)', [name]);
  return row ? Number(row.id) : undefined;
}

/** Products of `productIds` mapped to a criteria other than `exceptCriteriaId`. */
export async function productsMappedElsewhere(tx: TxHandle, productIds: readonly number[], exceptCriteriaId?: number): Promise<number[]> {
  const rows = await tx.query<{ product_id: string }>(
    'SELECT product_id FROM provisioning_criteria_product WHERE product_id = ANY($1::bigint[]) AND criteria_id IS DISTINCT FROM $2 ORDER BY product_id',
    [productIds.map(String), exceptCriteriaId ?? null]
  );
  return rows.map((r) => Number(r.product_id));
}

/** Every criteria's terms, by product it maps. */
export async function criteriaByProduct(tx: TxHandle): Promise<Map<number, CriteriaTerms>> {
  const criteria = await listCriteria(tx);
  const out = new Map<number, CriteriaTerms>();
  for (const c of criteria) {
    const terms: CriteriaTerms = {
      criteriaId: c.id,
      exposureBasis: c.exposureBasis,
      definitions: c.definitions.map((d) => ({
        categoryId: d.categoryId,
        minAge: d.minAge,
        maxAge: d.maxAge,
        percentage: d.percentage,
        liabilityAccountId: d.liabilityAccount.id,
        expenseAccountId: d.expenseAccount.id
      }))
    };
    for (const p of c.products) out.set(p.id, terms);
  }
  return out;
}

export async function anyDefinition(tx: TxHandle): Promise<boolean> {
  const [row] = await tx.query<{ found: boolean }>('SELECT EXISTS (SELECT 1 FROM provisioning_criteria_definition) AS found');
  return row!.found;
}

// ---------------------------------------------------------------------------------------- positions

/**
 * The active loans of mapped products at `runDate`, from the classification snapshot of that COB date,
 * grouped by office, currency, product, class and days past due. Undefined when the date has no complete
 * snapshot (its close of business has not run, or the snapshot was pruned).
 */
export async function positionsAt(tx: TxHandle, runDate: string): Promise<{ source: 'SNAPSHOT'; positions: LoanPosition[] } | undefined> {
  if (!(await snapshotComplete(tx, runDate))) return undefined;
  const rows = await tx.query<{
    office_id: string;
    currency_code: string;
    product_id: string;
    category_id: string;
    dpd: number;
    loans: string;
    principal: string;
    total: string;
    past_due: string;
  }>(
    `SELECT s.office_id, s.currency_code, s.product_id, s.category_id, s.days_past_due AS dpd, count(*) AS loans,
            sum(s.principal_outstanding) AS principal, sum(s.total_outstanding) AS total, sum(s.past_due) AS past_due
       FROM classification_snapshot s
      WHERE s.cob_date = $1 AND s.account_kind = 'LOAN' AND s.category_id IS NOT NULL
        AND s.product_id IN (SELECT product_id FROM provisioning_criteria_product)
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY 1, 2, 3, 4, 5`,
    [runDate]
  );
  return {
    source: 'SNAPSHOT',
    positions: rows.map((r) => ({
      loanCount: Number(r.loans),
      officeId: Number(r.office_id),
      currency: r.currency_code,
      productId: Number(r.product_id),
      categoryId: Number(r.category_id),
      daysPastDue: r.dpd,
      principalOutstanding: Money.fromDb(r.principal, r.currency_code),
      totalOutstanding: Money.fromDb(r.total, r.currency_code),
      pastDue: Money.fromDb(r.past_due, r.currency_code)
    }))
  };
}

// ------------------------------------------------------------------------------------------ entries

interface EntryRow {
  id: string;
  run_date: string;
  status: EntryStatus;
  source: 'SNAPSHOT' | 'LIVE';
  previous_entry_id: string | null;
  created_by: string;
  created_by_id: string | null;
  modified_by: string | null;
  modified_by_id: string | null;
  posted_by: string | null;
  posted_on: string | null;
  reserved: { currency: string; amount: string }[] | null;
}

const ENTRY_COLUMNS = `e.id, ${DATE('e.run_date')}, e.status, e.source, e.previous_entry_id, e.created_by, e.created_by_id,
  e.modified_by, e.modified_by_id, e.posted_by, ${DATE('e.posted_on')},
  (SELECT json_agg(json_build_object('currency', s.currency_code, 'amount', s.amount::text) ORDER BY s.currency_code)
     FROM (SELECT currency_code, sum(reserved) AS amount FROM provisioning_entry_line WHERE entry_id = e.id GROUP BY currency_code) s) AS reserved`;

const entry = (r: EntryRow): ProvisioningEntry => ({
  id: Number(r.id),
  runDate: r.run_date,
  status: r.status,
  source: r.source,
  ...(r.previous_entry_id !== null ? { previousEntryId: Number(r.previous_entry_id) } : {}),
  createdBy: r.created_by,
  ...(r.created_by_id !== null ? { createdById: Number(r.created_by_id) } : {}),
  ...(r.modified_by !== null ? { modifiedBy: r.modified_by } : {}),
  ...(r.modified_by_id !== null ? { modifiedById: Number(r.modified_by_id) } : {}),
  ...(r.posted_by !== null ? { postedBy: r.posted_by } : {}),
  ...(r.posted_on !== null ? { postedOn: r.posted_on } : {}),
  reserved: r.reserved ?? []
});

export async function findEntry(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<ProvisioningEntry | undefined> {
  if (options.lock) await tx.query('SELECT id FROM provisioning_entry WHERE id = $1 FOR UPDATE', [id]);
  const [row] = await tx.query<EntryRow>(`SELECT ${ENTRY_COLUMNS} FROM provisioning_entry e WHERE e.id = $1`, [id]);
  return row ? entry(row) : undefined;
}

export async function entryIdOn(tx: TxHandle, runDate: string): Promise<number | undefined> {
  const [row] = await tx.query<{ id: string }>('SELECT id FROM provisioning_entry WHERE run_date = $1', [runDate]);
  return row ? Number(row.id) : undefined;
}

/** Entries by run date, newest first (Fineract orders by created date, which is its run date). */
export async function listEntries(tx: TxHandle, page: { offset: number; limit: number }): Promise<{ total: number; items: ProvisioningEntry[] }> {
  const [count] = await tx.query<{ total: string }>('SELECT count(*) AS total FROM provisioning_entry');
  const rows = await tx.query<EntryRow>(`SELECT ${ENTRY_COLUMNS} FROM provisioning_entry e ORDER BY e.run_date DESC LIMIT $1 OFFSET $2`, [
    page.limit,
    page.offset
  ]);
  return { total: Number(count!.total), items: rows.map(entry) };
}

/** The latest posted run, optionally only those dated before `before`. */
export async function latestPosted(tx: TxHandle, before?: string): Promise<{ id: number; runDate: string } | undefined> {
  const [row] = await tx.query<{ id: string; run_date: string }>(
    `SELECT id, ${DATE('run_date')} FROM provisioning_entry WHERE status = 'POSTED' AND ($1::date IS NULL OR run_date < $1::date)
      ORDER BY run_date DESC LIMIT 1`,
    [before ?? null]
  );
  return row ? { id: Number(row.id), runDate: row.run_date } : undefined;
}

interface LineRow {
  entry_id: string;
  office_id: string;
  office_name: string;
  currency_code: string;
  product_id: string;
  category_id: string;
  category_name: string;
  liability_account_id: string;
  liability_code: string;
  liability_name: string;
  expense_account_id: string;
  expense_code: string;
  expense_name: string;
  criteria_id: string | null;
  exposure_basis: ExposureBasis;
  provision_pct: string;
  loan_count: number;
  overdue_days: number;
  exposure: string;
  reserved: string;
  previous: string;
  delta: string;
  journal_entry_id: string | null;
}

const LINE_FROM = `provisioning_entry_line l
  JOIN office o ON o.id = l.office_id
  JOIN provision_category c ON c.id = l.category_id
  JOIN gl_account la ON la.id = l.liability_account_id
  JOIN gl_account ea ON ea.id = l.expense_account_id`;

const LINE_COLUMNS = `l.entry_id, l.office_id, o.name AS office_name, l.currency_code, l.product_id,
  l.category_id, c.name AS category_name, l.liability_account_id, la.gl_code AS liability_code, la.name AS liability_name,
  l.expense_account_id, ea.gl_code AS expense_code, ea.name AS expense_name, l.criteria_id, l.exposure_basis, l.provision_pct,
  l.loan_count, l.overdue_days, l.exposure, l.reserved, l.previous, l.delta, l.journal_entry_id`;

const LINE_ORDER = 'l.entry_id, l.office_id, l.currency_code, l.product_id, l.category_id, l.liability_account_id, l.expense_account_id';

const line = (r: LineRow, names: ReadonlyMap<number, string>): StoredLine => {
  const money = (v: string) => Money.fromDb(v, r.currency_code);
  return {
    entryId: Number(r.entry_id),
    officeId: Number(r.office_id),
    officeName: r.office_name,
    currency: r.currency_code,
    productId: Number(r.product_id),
    productName: names.get(Number(r.product_id)) ?? '',
    categoryId: Number(r.category_id),
    categoryName: r.category_name,
    liabilityAccountId: Number(r.liability_account_id),
    liabilityAccount: { glCode: r.liability_code, name: r.liability_name },
    expenseAccountId: Number(r.expense_account_id),
    expenseAccount: { glCode: r.expense_code, name: r.expense_name },
    ...(r.criteria_id !== null ? { criteriaId: Number(r.criteria_id) } : {}),
    exposureBasis: r.exposure_basis,
    percentage: plain(r.provision_pct),
    loanCount: r.loan_count,
    overdueDays: r.overdue_days,
    exposure: money(r.exposure),
    reserved: money(r.reserved),
    previous: money(r.previous),
    delta: money(r.delta),
    ...(r.journal_entry_id !== null ? { journalEntryId: Number(r.journal_entry_id) } : {})
  };
};

export async function entryLines(tx: TxHandle, entryId: number): Promise<StoredLine[]> {
  const rows = await tx.query<LineRow>(`SELECT ${LINE_COLUMNS} FROM ${LINE_FROM} WHERE l.entry_id = $1 ORDER BY ${LINE_ORDER}`, [entryId]);
  const names = rows.length > 0 ? await loanProductNames() : new Map<number, string>();
  return rows.map((r) => line(r, names));
}

export interface LineQuery {
  entryId?: number;
  officeId?: number;
  productId?: number;
  categoryId?: number;
  offset: number;
  limit: number;
}

/** `/provisioningentries/entries`: lines across runs, filtered, newest run first. */
export async function queryLines(tx: TxHandle, q: LineQuery): Promise<{ total: number; items: StoredLine[] }> {
  const clauses: string[] = [];
  const params: BindValue[] = [];
  const add = (column: string, value: number | undefined) => {
    if (value === undefined) return;
    params.push(value);
    clauses.push(`${column} = $${params.length}`);
  };
  add('l.entry_id', q.entryId);
  add('l.office_id', q.officeId);
  add('l.product_id', q.productId);
  add('l.category_id', q.categoryId);
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const [count] = await tx.query<{ total: string }>(`SELECT count(*) AS total FROM provisioning_entry_line l ${where}`, params);
  const rows = await tx.query<LineRow>(
    `SELECT ${LINE_COLUMNS} FROM ${LINE_FROM} ${where} ORDER BY l.entry_id DESC, ${LINE_ORDER.replace('l.entry_id, ', '')}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, q.limit, q.offset]
  );
  const names = rows.length > 0 ? await loanProductNames() : new Map<number, string>();
  return { total: Number(count!.total), items: rows.map((r) => line(r, names)) };
}

/** A posted run's lines as the next run's previous figures (lines with an allowance only). */
export async function previousLines(tx: TxHandle, entryId: number): Promise<PreviousLine[]> {
  return (await entryLines(tx, entryId))
    .filter((l) => l.reserved.isPositive())
    .map((l) => ({
      officeId: l.officeId,
      currency: l.currency,
      productId: l.productId,
      categoryId: l.categoryId,
      liabilityAccountId: l.liabilityAccountId,
      expenseAccountId: l.expenseAccountId,
      exposureBasis: l.exposureBasis,
      percentage: l.percentage,
      reserved: l.reserved
    }));
}

export async function replaceLines(tx: TxHandle, entryId: number, lines: readonly ProvisionLine[]): Promise<void> {
  await tx.execute('DELETE FROM provisioning_entry_line WHERE entry_id = $1', [entryId]);
  for (const l of lines) {
    await tx.execute(
      `INSERT INTO provisioning_entry_line (entry_id, office_id, currency_code, product_id, category_id, liability_account_id, expense_account_id,
                                            criteria_id, exposure_basis, provision_pct, loan_count, overdue_days, exposure, reserved, previous, delta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        entryId,
        l.officeId,
        l.currency,
        l.productId,
        l.categoryId,
        l.liabilityAccountId,
        l.expenseAccountId,
        l.criteriaId ?? null,
        l.exposureBasis,
        l.percentage,
        l.loanCount,
        l.overdueDays,
        l.exposure.toDb(),
        l.reserved.toDb(),
        l.previous.toDb(),
        l.delta.toDb()
      ]
    );
  }
}
