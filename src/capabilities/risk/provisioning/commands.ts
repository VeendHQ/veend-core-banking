/**
 * Provisioning (05-modules/writeoff-provisioning.md FR-WO-05/06, BR-WO-04/04a/05/06; Fineract's
 * ProvisioningCategory, ProvisioningCriteria and ProvisioningEntries write services):
 *
 *   CREATE_PROVISIONCATEGORY  { categoryName, categoryDescription? }
 *   UPDATE_PROVISIONCATEGORY  { categoryId, categoryName?, categoryDescription? }
 *   DELETE_PROVISIONCATEGORY  { categoryId }           refused while a criteria or a run uses it
 *   CREATE_PROVISIONCRITERIA  { criteriaName, exposureBasis?, loanProducts?, definitions }
 *   UPDATE_PROVISIONCRITERIA  { criteriaId, criteriaName?, exposureBasis?, loanProducts?, definitions? }
 *   DELETE_PROVISIONCRITERIA  { criteriaId }           refused once a run has used it
 *   CREATE_PROVISIONENTRIES   { date, createjournalentries? }   a DRAFT run (posted too when asked)
 *   RECREATE_PROVISIONENTRIES { entryId }              rebuilds a DRAFT run (BR-WO-06)
 *   CREATE_PROVISIONJOURNALENTRIES { entryId }         posts a run's deltas; always waits for a checker
 *
 * Rules, with Fineract's codes where it has them:
 * - a criteria's definitions may not overlap (404 `error.msg.provisioning.criteria.definitions.are.overlapping`,
 *   Fineract's status) and name each category at most once [Extension, 403];
 * - `loanProducts` left out of a new criteria maps every loan product, as in Fineract; a product already in
 *   another criteria is refused (403 `...product.id(s).already.associated.existing.criteria`);
 * - the accounts: an enabled detail account each, the expense account an expense, the allowance account
 *   an asset (a contra-asset) or a liability [Extension, 403 `error.msg.provisioning.criteria.account.invalid`];
 * - a run per date (404 `error.msg.provisioningentry.already.exists.for.this.date`); posting a run dated on
 *   or before the latest posted one is refused (404 `error.msg.provisioning.journalentries.cannot.be.created`).
 *
 * [Extension] Fineract posts a run by reversing the previous run's journal entries and posting the new
 * amounts in full. Here a run posts the delta against the previous posted run, one journal entry per line
 * (office, currency, product, category): Dr expense / Cr allowance when the allowance grows, the reverse
 * when it shrinks (FR-WO-06). Lines are set against the latest posted run again when posted, so a run
 * drafted before another was posted still books the right delta.
 */

import { z } from 'zod';
import { defineCommand, type CommandContext } from '../../../platform/commands/define.js';
import { DomainRuleError } from '../../../platform/commands/errors.js';
import { uniqueViolation } from '../../../platform/tx/index.js';
import { findGlAccounts, glAccountNotFound, GL_ACCOUNT_TYPES, GL_ACCOUNT_USAGES, postSystemEntry } from '../../../kernel/accounting/contract.js';
import { readExposureProducts } from '../../../kernel/account/contract.js';
import { entityId, idOf, loanProductNotFound, nonNegativeDecimal, plainDecimal } from '../shared.js';
import { againstPrevious, classifyPositions, EXPOSURE_BASES, rangesOverlap, type ProvisionLine } from './calculate.js';
import {
  alreadyPosted,
  anyDefinition,
  cannotPost,
  categoryIdByName,
  categoryNotFound,
  criteriaByProduct,
  criteriaIdByName,
  criteriaNotFound,
  definitionsOverlap,
  duplicateCategory,
  duplicateCriteria,
  entryExists,
  entryIdOn,
  entryLines,
  entryNotFound,
  findCategory,
  findCriteria,
  findEntry,
  latestPosted,
  noCriteria,
  noSnapshot,
  positionsAt,
  previousLines,
  productsInOtherCriteria,
  productsMappedElsewhere,
  replaceLines,
  type ProvisioningCriteria
} from './store.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const age = z.number().int().min(0).max(100_000);

const actorOf = (ctx: Pick<CommandContext<unknown>, 'principal'>): { name: string; id: number | null } => ({
  name: ctx.principal.username ?? `${ctx.principal.actorType}:${ctx.principal.actorId}`,
  id: ctx.principal.actorType === 'USER' && /^\d+$/.test(ctx.principal.actorId) ? Number(ctx.principal.actorId) : null
});

// --------------------------------------------------------------------------------------- categories

const CATEGORY = 'provisioningcategories';

export const createProvisionCategory = defineCommand({
  type: 'CREATE_PROVISIONCATEGORY',
  permission: 'CREATE_PROVISIONCATEGORY',
  resource: CATEGORY,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ categoryName: z.string().trim().min(1).max(100), categoryDescription: z.string().max(300).nullish() }).strict(),
  async handle({ tx, payload, audit }) {
    if ((await categoryIdByName(tx, payload.categoryName)) !== undefined) throw duplicateCategory(payload.categoryName);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>('INSERT INTO provision_category (name, description) VALUES ($1, $2) RETURNING id', [
        payload.categoryName,
        payload.categoryDescription ?? null
      ]);
      id = idOf(row!.id);
    } catch (err) {
      if (uniqueViolation(err)) throw duplicateCategory(payload.categoryName);
      throw err;
    }
    audit({ entity: 'provision_category', entityId: id, after: { name: payload.categoryName, description: payload.categoryDescription ?? null } });
    return { result: { resourceId: id }, entity: 'provision_category', entityId: id };
  }
});

export const updateProvisionCategory = defineCommand({
  type: 'UPDATE_PROVISIONCATEGORY',
  permission: 'UPDATE_PROVISIONCATEGORY',
  resource: CATEGORY,
  capability: 'risk',
  idempotency: 'optional',
  schema: z
    .object({ categoryId: entityId, categoryName: z.string().trim().min(1).max(100).optional(), categoryDescription: z.string().max(300).nullish() })
    .strict(),
  async handle({ tx, payload, audit }) {
    const current = await findCategory(tx, payload.categoryId, { lock: true });
    if (!current) throw categoryNotFound(payload.categoryId);
    // [V] ProvisioningCategory.update: changes keyed by the request's parameter names.
    const changes: Record<string, unknown> = {};
    let name = current.name;
    let description = current.description ?? null;
    if (payload.categoryName !== undefined && payload.categoryName !== current.name) {
      const other = await categoryIdByName(tx, payload.categoryName);
      if (other !== undefined && other !== current.id) throw duplicateCategory(payload.categoryName);
      name = payload.categoryName;
      changes.categoryname = name;
    }
    if (payload.categoryDescription !== undefined && (payload.categoryDescription ?? null) !== description) {
      description = payload.categoryDescription ?? null;
      changes.categorydescription = description;
    }
    if (Object.keys(changes).length > 0) {
      await tx.execute('UPDATE provision_category SET name = $2, description = $3, updated_at = now() WHERE id = $1', [current.id, name, description]);
      audit({ entity: 'provision_category', entityId: current.id, before: current, after: { id: current.id, name, description } });
    }
    return { result: { resourceId: current.id, changes }, entity: 'provision_category', entityId: current.id };
  }
});

export const deleteProvisionCategory = defineCommand({
  type: 'DELETE_PROVISIONCATEGORY',
  permission: 'DELETE_PROVISIONCATEGORY',
  resource: CATEGORY,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ categoryId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findCategory(tx, payload.categoryId, { lock: true });
    if (!current) throw categoryNotFound(payload.categoryId);
    if (current.classRange) {
      // [Extension] the classification engine classes loans into it.
      throw new DomainRuleError('error.msg.provisioningcategory.is.classification.class', `Provisioning category ${current.name} is a classification class`, current.id);
    }
    const [use] = await tx.query<{ used: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM provisioning_criteria_definition WHERE category_id = $1)
           OR EXISTS (SELECT 1 FROM provisioning_entry_line WHERE category_id = $1) AS used`,
      [current.id]
    );
    if (use!.used) {
      // [V] ProvisioningCategoryCannotBeDeletedException; a category a run used is kept for the record too.
      throw new DomainRuleError(
        'error.msg.provisioningcategory.cannot.be.deleted.it.is.already.used.in.loanproduct',
        'This provisioning category cannot be deleted, it is already used in loan product',
        current.id
      );
    }
    await tx.execute('DELETE FROM provision_category WHERE id = $1', [current.id]);
    audit({ entity: 'provision_category', entityId: current.id, before: current });
    return { result: { resourceId: current.id }, entity: 'provision_category', entityId: current.id };
  }
});

// ----------------------------------------------------------------------------------------- criteria

const CRITERIA = 'provisioningcriteria';

const definitionInput = z
  .object({
    id: entityId.optional(),
    categoryId: entityId,
    minAge: age,
    maxAge: age,
    provisioningPercentage: nonNegativeDecimal,
    liabilityAccount: entityId,
    expenseAccount: entityId
  })
  .strict();
/** A definition as the commands keep it (written out: the tests' non-strict compile would make zod's output all optional). */
interface DefinitionInput {
  id?: number;
  categoryId: number;
  minAge: number;
  maxAge: number;
  provisioningPercentage: string;
  liabilityAccount: number;
  expenseAccount: number;
}

const criteriaFields = {
  criteriaName: z.string().trim().min(1).max(200),
  exposureBasis: z.enum(EXPOSURE_BASES).optional(),
  loanProducts: z.array(entityId).min(1).max(1000).optional()
};

/** [Extension] An account a criteria posts to must suit its side. */
const accountInvalid = (id: number, reason: string) =>
  new DomainRuleError('error.msg.provisioning.criteria.account.invalid', `General Ledger account ${id} cannot be used for provisioning: ${reason}`, id);

/** Check a criteria's full set of definitions: categories, ranges, percentages and accounts. */
async function checkDefinitions(tx: CommandContext<unknown>['tx'], definitions: readonly DefinitionInput[]): Promise<void> {
  const seen = new Set<number>();
  for (const d of definitions) {
    const category = await findCategory(tx, d.categoryId);
    if (!category) throw categoryNotFound(d.categoryId);
    // [Extension] ADR-011: the classification engine classes the loans; a definition only prices a class,
    // so it must be one and repeat its range (a criteria cannot class loans differently from CBN 761).
    if (!category.classRange) {
      throw new DomainRuleError(
        'error.msg.provisioning.criteria.category.not.a.classification.class',
        `Provisioning category ${category.id} (${category.name}) has no days-past-due range, so no loan is classed in it`,
        category.id
      );
    }
    if (d.minAge !== category.classRange.minDaysPastDue || d.maxAge !== category.classRange.maxDaysPastDue) {
      throw new DomainRuleError(
        'error.msg.provisioning.criteria.range.differs.from.classification',
        `Category ${category.name} classes loans ${category.classRange.minDaysPastDue} to ${category.classRange.maxDaysPastDue} days past due, not ${d.minAge} to ${d.maxAge}`,
        category.id,
        d.minAge,
        d.maxAge
      );
    }
    if (seen.has(d.categoryId)) {
      throw new DomainRuleError('error.msg.provisioning.criteria.category.duplicated', `Provisioning category ${d.categoryId} is defined twice`, d.categoryId);
    }
    seen.add(d.categoryId);
    // [V] maxAge > minAge in Fineract's validator; here a one-day range (PERFORMING: 0 to 0) is allowed [Extension].
    if (d.maxAge < d.minAge) {
      throw new DomainRuleError('error.msg.provisioning.criteria.maxAge.less.than.minAge', `The maximum age ${d.maxAge} is below the minimum age ${d.minAge}`, d.minAge, d.maxAge);
    }
    if (Number(d.provisioningPercentage) > 100) {
      throw new DomainRuleError('error.msg.provisioning.criteria.percentage.above.100', `The provisioning percentage ${d.provisioningPercentage} is above 100`, d.provisioningPercentage);
    }
  }
  for (let i = 0; i < definitions.length; i++) {
    for (let j = i + 1; j < definitions.length; j++) if (rangesOverlap(definitions[i]!, definitions[j]!)) throw definitionsOverlap();
  }
  const ids = [...new Set(definitions.flatMap((d) => [d.liabilityAccount, d.expenseAccount]))];
  const accounts = await findGlAccounts(tx, ids);
  for (const d of definitions) {
    for (const [id, side] of [
      [d.liabilityAccount, 'allowance'],
      [d.expenseAccount, 'expense']
    ] as const) {
      const account = accounts.get(id);
      if (!account) throw glAccountNotFound(id);
      if (account.usage !== GL_ACCOUNT_USAGES.DETAIL) throw accountInvalid(id, 'it is a header account');
      if (account.disabled) throw accountInvalid(id, 'it is disabled');
      if (side === 'expense' && account.type !== GL_ACCOUNT_TYPES.EXPENSE) throw accountInvalid(id, 'the expense account must be an expense account');
      if (side === 'allowance' && account.type !== GL_ACCOUNT_TYPES.ASSET && account.type !== GL_ACCOUNT_TYPES.LIABILITY) {
        throw accountInvalid(id, 'the allowance (liability) account must be an asset (contra-asset) or a liability account');
      }
    }
  }
}

async function checkProducts(tx: CommandContext<unknown>['tx'], productIds: readonly number[], criteriaId?: number): Promise<number[]> {
  const ids = [...new Set(productIds)].sort((a, b) => a - b);
  const known = new Set((await readExposureProducts('LOAN')).map((p) => p.id));
  for (const id of ids) if (!known.has(id)) throw loanProductNotFound(id);
  const elsewhere = await productsMappedElsewhere(tx, ids, criteriaId);
  if (elsewhere.length > 0) throw productsInOtherCriteria(elsewhere);
  return ids;
}

async function writeDefinitions(tx: CommandContext<unknown>['tx'], criteriaId: number, definitions: readonly DefinitionInput[]): Promise<void> {
  await tx.execute('DELETE FROM provisioning_criteria_definition WHERE criteria_id = $1', [criteriaId]);
  for (const d of definitions) {
    await tx.execute(
      `INSERT INTO provisioning_criteria_definition (criteria_id, category_id, min_age, max_age, provision_pct, liability_account_id, expense_account_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [criteriaId, d.categoryId, d.minAge, d.maxAge, plainDecimal(d.provisioningPercentage), d.liabilityAccount, d.expenseAccount]
    );
  }
}

async function writeProducts(tx: CommandContext<unknown>['tx'], criteriaId: number, productIds: readonly number[]): Promise<void> {
  await tx.execute('DELETE FROM provisioning_criteria_product WHERE criteria_id = $1', [criteriaId]);
  for (const id of productIds) await tx.execute('INSERT INTO provisioning_criteria_product (product_id, criteria_id) VALUES ($1, $2)', [id, criteriaId]);
}

const criteriaAudit = (c: ProvisioningCriteria) => ({
  name: c.name,
  exposureBasis: c.exposureBasis,
  products: c.products.map((p) => p.id),
  definitions: c.definitions.map((d) => ({
    categoryId: d.categoryId,
    minAge: d.minAge,
    maxAge: d.maxAge,
    percentage: d.percentage,
    liabilityAccount: d.liabilityAccount.id,
    expenseAccount: d.expenseAccount.id
  }))
});

export const createProvisionCriteria = defineCommand({
  type: 'CREATE_PROVISIONCRITERIA',
  permission: 'CREATE_PROVISIONCRITERIA',
  resource: CRITERIA,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ ...criteriaFields, definitions: z.array(definitionInput).min(1).max(100) }).strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    if ((await criteriaIdByName(tx, payload.criteriaName)) !== undefined) throw duplicateCriteria(payload.criteriaName);
    await checkDefinitions(tx, payload.definitions as DefinitionInput[]);
    // [V] Without `loanProducts`, every loan product.
    const products = await checkProducts(tx, payload.loanProducts ?? (await readExposureProducts('LOAN')).map((p) => p.id));
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>('INSERT INTO provisioning_criteria (name, exposure_basis, created_by) VALUES ($1, $2, $3) RETURNING id', [
        payload.criteriaName,
        payload.exposureBasis ?? 'TOTAL_OUTSTANDING_PRINCIPAL',
        actorOf(ctx).name
      ]);
      id = idOf(row!.id);
    } catch (err) {
      if (uniqueViolation(err)) throw duplicateCriteria(payload.criteriaName);
      throw err;
    }
    await writeDefinitions(tx, id, payload.definitions as DefinitionInput[]);
    await writeProducts(tx, id, products);
    audit({ entity: 'provisioning_criteria', entityId: id, after: criteriaAudit((await findCriteria(tx, id))!) });
    return { result: { resourceId: id }, entity: 'provisioning_criteria', entityId: id };
  }
});

export const updateProvisionCriteria = defineCommand({
  type: 'UPDATE_PROVISIONCRITERIA',
  permission: 'UPDATE_PROVISIONCRITERIA',
  resource: CRITERIA,
  capability: 'risk',
  idempotency: 'optional',
  schema: z
    .object({
      criteriaId: entityId,
      ...criteriaFields,
      criteriaName: criteriaFields.criteriaName.optional(),
      definitions: z.array(definitionInput.partial({ categoryId: true, minAge: true, maxAge: true, provisioningPercentage: true, liabilityAccount: true, expenseAccount: true })).min(1).max(100).optional()
    })
    .strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    const current = await findCriteria(tx, payload.criteriaId, { lock: true });
    if (!current) throw criteriaNotFound(payload.criteriaId);
    const changes: Record<string, unknown> = {};
    if (payload.criteriaName !== undefined && payload.criteriaName !== current.name) {
      const other = await criteriaIdByName(tx, payload.criteriaName);
      if (other !== undefined && other !== current.id) throw duplicateCriteria(payload.criteriaName);
      changes.criteriaName = payload.criteriaName;
    }
    if (payload.exposureBasis !== undefined && payload.exposureBasis !== current.exposureBasis) changes.exposureBasis = payload.exposureBasis;
    // [V] Each definition sent updates the one with its `id` (or, here, its category); one with a new category is added.
    let definitions: DefinitionInput[] | undefined;
    if (payload.definitions) {
      const next = new Map<number, DefinitionInput>(
        current.definitions.map((d) => [
          d.categoryId,
          {
            categoryId: d.categoryId,
            minAge: d.minAge,
            maxAge: d.maxAge,
            provisioningPercentage: d.percentage,
            liabilityAccount: d.liabilityAccount.id,
            expenseAccount: d.expenseAccount.id
          }
        ])
      );
      for (const sent of payload.definitions) {
        const byId = sent.id !== undefined ? current.definitions.find((d) => d.id === sent.id) : undefined;
        if (sent.id !== undefined && !byId) {
          throw new DomainRuleError('error.msg.provisioning.criteria.definition.id.invalid', `Provisioning Criteria ${current.id} has no definition ${sent.id}`, sent.id);
        }
        const categoryId = byId?.categoryId ?? sent.categoryId;
        if (categoryId === undefined) {
          throw new DomainRuleError('error.msg.provisioning.criteria.definition.category.required', 'A new definition needs its categoryId', sent.id ?? null);
        }
        if (byId && sent.categoryId !== undefined && sent.categoryId !== byId.categoryId) {
          throw new DomainRuleError('error.msg.provisioning.criteria.definition.category.cannot.change', `Definition ${byId.id}'s category cannot change`, byId.id);
        }
        const base = next.get(categoryId);
        const merged = { ...base, ...Object.fromEntries(Object.entries(sent).filter(([k, v]) => v !== undefined && k !== 'id')), categoryId };
        const parsed = definitionInput.safeParse(merged);
        if (!parsed.success) {
          throw new DomainRuleError('error.msg.provisioning.criteria.definition.incomplete', `A new definition for category ${categoryId} needs every field`, categoryId);
        }
        next.set(categoryId, parsed.data as DefinitionInput);
      }
      definitions = [...next.values()].sort((a, b) => a.categoryId - b.categoryId);
      await checkDefinitions(tx, definitions);
      changes.definitions = definitions.map((d) => ({ ...d, provisioningPercentage: plainDecimal(d.provisioningPercentage) }));
    }
    let products: number[] | undefined;
    if (payload.loanProducts) {
      products = await checkProducts(tx, payload.loanProducts, current.id);
      if (products.join() !== current.products.map((p) => p.id).join()) changes.loanProducts = products;
    }
    if (Object.keys(changes).length > 0) {
      await tx.execute('UPDATE provisioning_criteria SET name = $2, exposure_basis = $3, updated_by = $4, updated_at = now() WHERE id = $1', [
        current.id,
        payload.criteriaName ?? current.name,
        payload.exposureBasis ?? current.exposureBasis,
        actorOf(ctx).name
      ]);
      if (definitions) await writeDefinitions(tx, current.id, definitions);
      if (products) await writeProducts(tx, current.id, products);
      audit({ entity: 'provisioning_criteria', entityId: current.id, before: criteriaAudit(current), after: criteriaAudit((await findCriteria(tx, current.id))!) });
    }
    return { result: { resourceId: current.id, changes }, entity: 'provisioning_criteria', entityId: current.id };
  }
});

export const deleteProvisionCriteria = defineCommand({
  type: 'DELETE_PROVISIONCRITERIA',
  permission: 'DELETE_PROVISIONCRITERIA',
  resource: CRITERIA,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ criteriaId: entityId }).strict(),
  async handle({ tx, payload, audit }) {
    const current = await findCriteria(tx, payload.criteriaId, { lock: true });
    if (!current) throw criteriaNotFound(payload.criteriaId);
    const [use] = await tx.query<{ used: boolean }>('SELECT EXISTS (SELECT 1 FROM provisioning_entry_line WHERE criteria_id = $1) AS used', [current.id]);
    if (use!.used) {
      // [V] ProvisioningCriteriaCannotBeDeletedException.
      throw new DomainRuleError(
        'error.msg.provisioningcriteria.id.usedin.provisioning.entries',
        `Provisioning Criteria with identifier ${current.id} cannot be deleted as it is used in provisioning entries`,
        current.id
      );
    }
    await tx.execute('DELETE FROM provisioning_criteria WHERE id = $1', [current.id]);
    audit({ entity: 'provisioning_criteria', entityId: current.id, before: criteriaAudit(current) });
    return { result: { resourceId: current.id }, entity: 'provisioning_criteria', entityId: current.id };
  }
});

// ------------------------------------------------------------------------------------------ entries

const ENTRY = 'provisioningentry';

/** This run's own lines, computed from the loans at its date (BR-WO-04/05), set against the latest posted run before it. */
async function computeLines(tx: CommandContext<unknown>['tx'], runDate: string) {
  const found = await positionsAt(tx, runDate);
  if (!found) throw noSnapshot(runDate);
  const own = classifyPositions(found.positions, await criteriaByProduct(tx));
  const previous = await latestPosted(tx, runDate);
  const lines = againstPrevious(own, previous ? await previousLines(tx, previous.id) : []);
  return { source: found.source, previous, lines };
}

/** Post a run (FR-WO-06): its own lines set against the latest posted run, then one entry per line with a delta. */
async function postEntry(ctx: CommandContext<unknown>, entryId: number): Promise<{ lines: ProvisionLine[]; journalEntries: number }> {
  const { tx, businessDate, commandId, principal, emit } = ctx;
  const entry = await findEntry(tx, entryId, { lock: true });
  if (!entry) throw entryNotFound(entryId);
  if (entry.status === 'POSTED') throw alreadyPosted(entry.id);
  const latest = await latestPosted(tx);
  if (latest && latest.runDate >= entry.runDate) throw cannotPost(latest.runDate, entry.runDate);
  const own = (await entryLines(tx, entry.id)).filter((l) => l.loanCount > 0);
  const lines = againstPrevious(own, latest ? await previousLines(tx, latest.id) : []);
  await replaceLines(tx, entry.id, lines);
  let journalEntries = 0;
  for (const l of lines) {
    if (l.delta.isZero()) continue;
    const amount = l.delta.abs();
    const grow = l.delta.isPositive();
    const posted = await postSystemEntry(
      { tx, commandId, businessDate, principal, emit },
      {
        event: 'PROVISIONING',
        officeId: l.officeId,
        currency: l.currency,
        date: entry.runDate,
        debits: [{ glAccountId: grow ? l.expenseAccountId : l.liabilityAccountId, amount }],
        credits: [{ glAccountId: grow ? l.liabilityAccountId : l.expenseAccountId, amount }],
        // [V] Fineract's provisioning transaction id: "P" and the entry's id.
        transactionRef: `P${entry.id}`,
        source: { type: 'PROVISIONING', id: entry.id },
        comments: `Provisioning ${entry.runDate}: product ${l.productId}, category ${l.categoryId}`
      }
    );
    journalEntries += 1;
    await tx.execute(
      `UPDATE provisioning_entry_line SET journal_entry_id = $8
        WHERE entry_id = $1 AND office_id = $2 AND currency_code = $3 AND product_id = $4 AND category_id = $5
          AND liability_account_id = $6 AND expense_account_id = $7`,
      [entry.id, l.officeId, l.currency, l.productId, l.categoryId, l.liabilityAccountId, l.expenseAccountId, posted.id]
    );
  }
  await tx.execute(
    `UPDATE provisioning_entry SET status = 'POSTED', previous_entry_id = $2, posted_by = $3, posted_on = $4, posted_command_id = $5 WHERE id = $1`,
    [entry.id, latest?.id ?? null, actorOf(ctx).name, businessDate, commandId]
  );
  emit({
    type: 'provisioning.posted',
    aggregate: { type: 'provisioning_entry', id: entry.id },
    data: { entryId: entry.id, runDate: entry.runDate, previousEntryId: latest?.id ?? null, journalEntries, totals: totalsOf(lines) }
  });
  return { lines, journalEntries };
}

function totalsOf(lines: readonly ProvisionLine[]): { currency: string; reserved: string; delta: string }[] {
  const totals = new Map<string, { reserved: ProvisionLine['reserved']; delta: ProvisionLine['delta'] }>();
  for (const l of lines) {
    const t = totals.get(l.currency);
    totals.set(l.currency, t ? { reserved: t.reserved.plus(l.reserved), delta: t.delta.plus(l.delta) } : { reserved: l.reserved, delta: l.delta });
  }
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, t]) => ({ currency, reserved: t.reserved.toDb(), delta: t.delta.toDb() }));
}

export const createProvisioningEntries = defineCommand({
  type: 'CREATE_PROVISIONENTRIES',
  permission: 'CREATE_PROVISIONENTRIES',
  resource: ENTRY,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ date: isoDate, createjournalentries: z.boolean().optional() }).strict(),
  // Posting always waits for a checker (FR-WO-06): a run asked to post at once is held as a whole.
  requiresChecker: (_tx, payload) => Promise.resolve(payload.createjournalentries === true),
  async handle(ctx) {
    const { tx, payload, businessDate, commandId, audit } = ctx;
    if (payload.date > businessDate) {
      throw new DomainRuleError('error.msg.provisioningentry.date.after.business.date', `The run date ${payload.date} is after the business date ${businessDate}`, payload.date);
    }
    if (!(await anyDefinition(tx))) throw noCriteria();
    const existing = await entryIdOn(tx, payload.date);
    if (existing !== undefined) throw entryExists(existing, payload.date);
    const { source, previous, lines } = await computeLines(tx, payload.date);
    const actor = actorOf(ctx);
    let id: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO provisioning_entry (run_date, status, source, previous_entry_id, created_by, created_by_id, created_command_id)
         VALUES ($1, 'DRAFT', $2, $3, $4, $5, $6) RETURNING id`,
        [payload.date, source, previous?.id ?? null, actor.name, actor.id, commandId]
      );
      id = idOf(row!.id);
    } catch (err) {
      if (uniqueViolation(err)) throw entryExists(0, payload.date);
      throw err;
    }
    await replaceLines(tx, id, lines);
    let posted: { journalEntries: number } | undefined;
    if (payload.createjournalentries) posted = await postEntry(ctx, id);
    audit({ entity: 'provisioning_entry', entityId: id, after: { runDate: payload.date, source, lines: lines.length, totals: totalsOf(lines), posted: Boolean(posted) } });
    return { result: { resourceId: id }, entity: 'provisioning_entry', entityId: id };
  }
});

export const recreateProvisioningEntries = defineCommand({
  type: 'RECREATE_PROVISIONENTRIES',
  permission: 'RECREATE_PROVISIONENTRIES',
  resource: ENTRY,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ entryId: entityId }).strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    const entry = await findEntry(tx, payload.entryId, { lock: true });
    if (!entry) throw entryNotFound(payload.entryId);
    if (entry.status === 'POSTED') throw alreadyPosted(entry.id);
    const { source, previous, lines } = await computeLines(tx, entry.runDate);
    await replaceLines(tx, entry.id, lines);
    const actor = actorOf(ctx);
    await tx.execute('UPDATE provisioning_entry SET source = $2, previous_entry_id = $3, modified_by = $4, modified_by_id = $5, modified_at = now() WHERE id = $1', [
      entry.id,
      source,
      previous?.id ?? null,
      actor.name,
      actor.id
    ]);
    audit({ entity: 'provisioning_entry', entityId: entry.id, before: { source: entry.source, totals: entry.reserved }, after: { source, lines: lines.length, totals: totalsOf(lines) } });
    return { result: { resourceId: entry.id }, entity: 'provisioning_entry', entityId: entry.id };
  }
});

export const createProvisioningJournalEntries = defineCommand({
  type: 'CREATE_PROVISIONJOURNALENTRIES',
  permission: 'CREATE_PROVISIONJOURNALENTRIES',
  resource: ENTRY,
  capability: 'risk',
  idempotency: 'optional',
  schema: z.object({ entryId: entityId }).strict(),
  requiresChecker: () => Promise.resolve(true),
  async handle(ctx) {
    const { payload, audit } = ctx;
    const { lines, journalEntries } = await postEntry(ctx, payload.entryId);
    audit({ entity: 'provisioning_entry', entityId: payload.entryId, after: { status: 'POSTED', journalEntries, totals: totalsOf(lines) } });
    return { result: { resourceId: payload.entryId }, entity: 'provisioning_entry', entityId: payload.entryId };
  }
});

export const PROVISIONING_COMMANDS = [
  createProvisionCategory,
  updateProvisionCategory,
  deleteProvisionCategory,
  createProvisionCriteria,
  updateProvisionCriteria,
  deleteProvisionCriteria,
  createProvisioningEntries,
  recreateProvisioningEntries,
  createProvisioningJournalEntries
];
