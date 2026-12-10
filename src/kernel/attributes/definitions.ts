/**
 * Datatable definition commands (FR-EXT-01, BR-EXT-02/05; Fineract DatatablesApiResource). They change
 * rows in `datatable` and publish the entity's attribute schema; no table is ever created or altered.
 *
 * - CREATE_DATATABLE registers it at once, as Fineract does. Multi-row datatables are not offered
 *   (spec §3): they become proper tables when needed. `Dropdown` columns wait for code values.
 * - UPDATE_DATATABLE adds, changes and drops columns. Nothing that would lose or invalidate stored
 *   values is allowed (BR-EXT-02): a column with values is not dropped or renamed, a String only grows,
 *   a column becomes mandatory only when every row has it, unique only when no two rows share a value.
 *   Moving a datatable to another application table needs it empty.
 * - DELETE_DATATABLE needs it empty. DEREGISTER hides a datatable (its values stay); REGISTER shows it
 *   again. The seeded `userdata` and `loandata` cannot be deleted, and their seeded columns not changed.
 * - Every change that alters an entity's document schema adds an attribute_schema version.
 * [A version] Error codes marked [A] are unverified against the pinned release (D12).
 */

import { z, ZodError, type ZodIssue } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { CommandValidationError, DataIntegrityViolationError, DomainRuleError } from '../../platform/commands/errors.js';
import type { TxHandle } from '../../platform/tx/index.js';
import {
  activeSchema,
  APP_TABLE_NAMES,
  APP_TABLES,
  COLUMN_TYPES,
  datatableHasData,
  datatableHasDuplicates,
  datatableHasRowWithout,
  datatableNotFound,
  definitionsOf,
  findDatatable,
  type AppTableName,
  type AttributeEntity,
  type ColumnType,
  type Datatable,
  type DatatableColumn
} from './model.js';
import { canonicalJson, entitySchema, STRING_MAX_LENGTH } from './schema.js';

const RESOURCE = 'datatable';
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,49}$/;
const COLUMN_NAME = /^[A-Za-z][A-Za-z0-9_ ]{0,49}$/;

/** The seeded columns of the system datatables (FR-EXT-05): veend-tenant writes them. */
export const SYSTEM_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  userdata: ['email'],
  loandata: ['loanReason', 'channel', 'remitaMandateReference']
};

// ---------------------------------------------------------------------------------------------
// Input

const columnInput = z
  .object({
    name: z.string(),
    type: z.string(),
    length: z.number().int().optional(),
    mandatory: z.boolean().optional(),
    unique: z.boolean().optional(),
    indexed: z.boolean().optional(),
    code: z.string().optional(),
    after: z.string().optional()
  })
  .strict();
type ColumnInput = z.infer<typeof columnInput>;

const changeColumnInput = z
  .object({
    name: z.string(),
    newName: z.string().optional(),
    length: z.number().int().optional(),
    mandatory: z.boolean().optional(),
    unique: z.boolean().optional(),
    indexed: z.boolean().optional(),
    code: z.string().optional(),
    newCode: z.string().optional(),
    after: z.string().optional()
  })
  .strict();

const apptableName = z.enum(APP_TABLE_NAMES as [AppTableName, ...AppTableName[]]);
const entitySubType = z.enum(['PERSON', 'ENTITY']).nullable().optional();
const datatableName = z.string().regex(NAME, 'Letters, digits and _ only, starting with a letter, at most 50 characters');

const issue = (path: (string | number)[], code: string, message: string): ZodIssue => ({
  code: 'custom',
  path,
  message,
  params: { fineractCode: code }
});

const TYPES = new Map<string, ColumnType | 'Dropdown'>([...COLUMN_TYPES.map((t) => [t.toLowerCase(), t] as const), ['dropdown', 'Dropdown']]);

/** Column names reserved for an application table: its key column and Fineract's request parameters. */
function reservedNames(apptable: AppTableName): Set<string> {
  return new Set(['id', APP_TABLES[apptable].idColumn, 'dateformat', 'locale']);
}

function columnNameIssues(name: string, path: (string | number)[], apptable: AppTableName): ZodIssue[] {
  if (!COLUMN_NAME.test(name)) {
    return [issue(path, 'validation.msg.datatable.column.name.invalid', 'A column name has letters, digits, _ and spaces, starts with a letter, at most 50 characters.')];
  }
  if (reservedNames(apptable).has(name.toLowerCase())) {
    return [issue(path, 'validation.msg.datatable.column.name.reserved', `\`${name}\` is reserved.`)];
  }
  return [];
}

/** A column from Fineract's input, or the issues that stop it. */
function readColumn(raw: ColumnInput, path: (string | number)[], apptable: AppTableName): { column?: DatatableColumn; issues: ZodIssue[] } {
  const issues: ZodIssue[] = [];
  const name = raw.name.trim();
  issues.push(...columnNameIssues(name, [...path, 'name'], apptable));
  const type = TYPES.get(raw.type.trim().toLowerCase());
  if (type === undefined) {
    issues.push(
      issue([...path, 'type'], 'validation.msg.datatable.column.type.is.not.one.of.expected.enumerations', `The column type must be one of [ ${COLUMN_TYPES.join(', ')} ].`)
    );
  } else if (type === 'Dropdown') {
    issues.push(issue([...path, 'type'], 'validation.msg.datatable.column.type.dropdown.not.supported', 'Dropdown columns need code values, which are not available yet.'));
  }
  if (type === 'String') {
    if (raw.length === undefined) {
      issues.push(issue([...path, 'length'], 'validation.msg.datatable.column.length.must.be.provided.when.type.is.string', 'A String column needs a length.'));
    } else if (raw.length < 1 || raw.length > STRING_MAX_LENGTH) {
      issues.push(issue([...path, 'length'], 'validation.msg.datatable.column.length.out.of.range', `The length must be between 1 and ${STRING_MAX_LENGTH}.`));
    }
  } else if (raw.length !== undefined && type !== undefined) {
    issues.push(issue([...path, 'length'], 'validation.msg.datatable.column.length.not.supported.for.type', `A ${type} column takes no length.`));
  }
  if (raw.code !== undefined) {
    issues.push(issue([...path, 'code'], 'validation.msg.datatable.column.code.not.supported', 'Code values are not available yet.'));
  }
  if (issues.length || type === undefined || type === 'Dropdown') return { issues };
  return {
    issues,
    column: {
      name,
      type,
      ...(type === 'String' ? { length: raw.length } : {}),
      mandatory: raw.mandatory ?? false,
      unique: raw.unique ?? false,
      indexed: raw.indexed ?? false
    }
  };
}

function duplicateNameIssues(names: Array<{ name: string; path: (string | number)[] }>): ZodIssue[] {
  const seen = new Set<string>();
  const issues: ZodIssue[] = [];
  for (const { name, path } of names) {
    const key = name.trim().toLowerCase();
    if (seen.has(key)) issues.push(issue(path, 'validation.msg.datatable.column.name.duplicate', `The column \`${name.trim()}\` is listed twice.`));
    seen.add(key);
  }
  return issues;
}

function invalid(issues: ZodIssue[]): CommandValidationError {
  return new CommandValidationError(RESOURCE, new ZodError(issues));
}

// ---------------------------------------------------------------------------------------------
// Shared

/**
 * Publish an entity's attribute schema from its definitions: a new version when it differs from the
 * active one (FR-EXT-01). Returns the active version afterwards.
 */
export async function publishSchema(tx: TxHandle, entity: AttributeEntity): Promise<number> {
  await tx.advisoryLock(`attribute_schema:${entity}`);
  const schema = entitySchema(await definitionsOf(tx, entity));
  const active = await activeSchema(tx, entity);
  if (canonicalJson(active.schema) === canonicalJson(schema)) return active.version;
  await tx.execute('UPDATE attribute_schema SET active = false WHERE entity = $1 AND active', [entity]);
  await tx.execute('INSERT INTO attribute_schema (entity, version, schema, active) VALUES ($1, $2, $3::jsonb, true)', [
    entity,
    active.version + 1,
    JSON.stringify(schema)
  ]);
  return active.version + 1;
}

async function lockDatatable(tx: TxHandle, name: string): Promise<Datatable> {
  const found = await findDatatable(tx, name, { lock: true });
  if (!found) throw datatableNotFound(name);
  return found;
}

async function saveDefinition(tx: TxHandle, before: Datatable, after: Datatable): Promise<void> {
  await tx.execute(
    `UPDATE datatable SET apptable = $2, entity_subtype = $3, columns = $4::jsonb, registered = $5, updated_at = now() WHERE name = $1`,
    [before.name, after.apptable, after.entitySubType ?? null, JSON.stringify(after.columns), after.registered]
  );
  const entities = new Set([APP_TABLES[before.apptable].entity, APP_TABLES[after.apptable].entity]);
  for (const entity of entities) await publishSchema(tx, entity);
}

/** Moving a datatable to another application table (or entity sub-type) needs it empty. */
async function checkMove(tx: TxHandle, before: Datatable, apptable: AppTableName, subType: Datatable['entitySubType']): Promise<void> {
  const moved = apptable !== before.apptable || (subType ?? null) !== (before.entitySubType ?? null);
  if (!moved) return;
  if (before.systemDefined && apptable !== before.apptable) {
    throw new DomainRuleError('error.msg.datatable.system.defined.cannot.be.moved', `Datatable \`${before.name}\` is system-defined.`, before.name);
  }
  if (await datatableHasData(tx, before)) {
    throw new DomainRuleError(
      'error.msg.datatable.has.data.cannot.be.moved',
      `Datatable \`${before.name}\` holds entries, so it cannot move to another application table or sub-type.`,
      before.name
    );
  }
}

const subTypeIssues = (apptable: AppTableName, subType: unknown): ZodIssue[] =>
  subType && apptable !== 'm_client'
    ? [issue(['entitySubType'], 'validation.msg.datatable.entitySubType.only.for.m_client', 'An entity sub-type applies to m_client only.')]
    : [];

const view = (d: Datatable) => ({ name: d.name, apptable: d.apptable, entitySubType: d.entitySubType ?? null, columns: d.columns, registered: d.registered });

// ---------------------------------------------------------------------------------------------
// CREATE_DATATABLE

export const createDatatable = defineCommand({
  type: 'CREATE_DATATABLE',
  permission: 'CREATE_DATATABLE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      datatableName,
      apptableName,
      entitySubType,
      multiRow: z.boolean().optional(),
      columns: z.array(columnInput).min(1).max(50)
    })
    .strict()
    .superRefine((v, ctx) => {
      if (/^m_/i.test(v.datatableName)) ctx.addIssue(issue(['datatableName'], 'validation.msg.datatable.datatableName.cannot.start.with.m_', 'The prefix m_ is reserved.'));
      if (v.multiRow) ctx.addIssue(issue(['multiRow'], 'validation.msg.datatable.multiRow.not.supported', 'Multi-row datatables are not offered.'));
      for (const i of subTypeIssues(v.apptableName, v.entitySubType)) ctx.addIssue(i);
      v.columns.forEach((c, i) => readColumn(c, ['columns', i], v.apptableName).issues.forEach((x) => ctx.addIssue(x)));
      duplicateNameIssues(v.columns.map((c, i) => ({ name: c.name, path: ['columns', i, 'name'] }))).forEach((x) => ctx.addIssue(x));
    }),
  async handle({ tx, payload, audit }) {
    if (await findDatatable(tx, payload.datatableName)) {
      throw new DataIntegrityViolationError(
        'error.msg.datatable.duplicate',
        `Datatable \`${payload.datatableName}\` already exists.`,
        'datatableName',
        payload.datatableName
      );
    }
    const columns = payload.columns.map((c, i) => readColumn(c, ['columns', i], payload.apptableName).column!);
    const [row] = await tx.query<{ id: string }>(
      'INSERT INTO datatable (name, apptable, entity_subtype, columns) VALUES ($1, $2, $3, $4::jsonb) RETURNING id',
      [payload.datatableName, payload.apptableName, payload.entitySubType ?? null, JSON.stringify(columns)]
    );
    const version = await publishSchema(tx, APP_TABLES[payload.apptableName].entity);
    const created: Datatable = {
      id: Number(row.id),
      name: payload.datatableName,
      apptable: payload.apptableName,
      ...(payload.entitySubType ? { entitySubType: payload.entitySubType } : {}),
      columns,
      registered: true,
      systemDefined: false
    };
    audit({ entity: 'datatable', entityId: created.id, after: { ...view(created), schemaVersion: version } });
    return { result: { resourceIdentifier: payload.datatableName }, entity: 'datatable', entityId: created.id };
  }
});

// ---------------------------------------------------------------------------------------------
// UPDATE_DATATABLE

export const updateDatatable = defineCommand({
  type: 'UPDATE_DATATABLE',
  permission: 'UPDATE_DATATABLE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      datatableName: z.string().min(1),
      apptableName: apptableName.optional(),
      entitySubType,
      addColumns: z.array(columnInput).max(50).optional(),
      changeColumns: z.array(changeColumnInput).max(50).optional(),
      dropColumns: z.array(z.object({ name: z.string() }).strict()).max(50).optional()
    })
    .strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockDatatable(tx, payload.datatableName);
    const apptable = payload.apptableName ?? before.apptable;
    const subType = payload.entitySubType === undefined ? before.entitySubType : (payload.entitySubType ?? undefined);
    const issues: ZodIssue[] = [...subTypeIssues(apptable, subType)];
    const system = before.systemDefined ? new Set((SYSTEM_COLUMNS[before.name] ?? []).map((n) => n.toLowerCase())) : new Set<string>();
    let columns = before.columns.map((c) => ({ ...c }));
    const find = (name: string) => columns.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
    const columnMissing = (name: string, path: (string | number)[]) =>
      issue(path, 'validation.msg.datatable.column.not.found', `Datatable \`${before.name}\` has no column \`${name.trim()}\`.`);
    const systemColumn = (name: string) =>
      new DomainRuleError('error.msg.datatable.system.defined.column.cannot.be.changed', `Column \`${name}\` of \`${before.name}\` is system-defined.`, name);

    // Drops first, so a column can be dropped and added again in one request.
    for (const [i, drop] of (payload.dropColumns ?? []).entries()) {
      const column = find(drop.name);
      if (!column) {
        issues.push(columnMissing(drop.name, ['dropColumns', i, 'name']));
        continue;
      }
      if (system.has(column.name.toLowerCase())) throw systemColumn(column.name);
      if (await datatableHasData(tx, before, column.name)) {
        throw new DomainRuleError(
          'error.msg.datatable.column.has.data.cannot.be.dropped',
          `Column \`${column.name}\` holds values; copy them out with a migration before dropping it (BR-EXT-02).`,
          column.name
        );
      }
      columns = columns.filter((c) => c !== column);
    }

    for (const [i, change] of (payload.changeColumns ?? []).entries()) {
      const path = ['changeColumns', i];
      const column = find(change.name);
      if (!column) {
        issues.push(columnMissing(change.name, [...path, 'name']));
        continue;
      }
      if (system.has(column.name.toLowerCase())) throw systemColumn(column.name);
      if (change.code !== undefined || change.newCode !== undefined) {
        issues.push(issue([...path, 'code'], 'validation.msg.datatable.column.code.not.supported', 'Code values are not available yet.'));
      }
      if (change.length !== undefined) {
        if (column.type !== 'String') {
          issues.push(issue([...path, 'length'], 'validation.msg.datatable.column.length.not.supported.for.type', `A ${column.type} column takes no length.`));
        } else if (change.length > STRING_MAX_LENGTH) {
          issues.push(issue([...path, 'length'], 'validation.msg.datatable.column.length.out.of.range', `The length must be between 1 and ${STRING_MAX_LENGTH}.`));
        } else if (change.length < (column.length ?? 0)) {
          throw new DomainRuleError('error.msg.datatable.column.length.cannot.shrink', `Column \`${column.name}\` can only grow (BR-EXT-02).`, column.name);
        } else {
          column.length = change.length;
        }
      }
      if (change.mandatory === true && !column.mandatory && (await datatableHasRowWithout(tx, before, column.name))) {
        throw new DomainRuleError(
          'error.msg.datatable.column.has.empty.rows.cannot.be.mandatory',
          `Some entries have no \`${column.name}\`, so it cannot become mandatory.`,
          column.name
        );
      }
      if (change.unique === true && !column.unique && (await datatableHasDuplicates(tx, before, column.name))) {
        throw new DomainRuleError(
          'error.msg.datatable.column.has.duplicates.cannot.be.unique',
          `Some entries share a \`${column.name}\`, so it cannot become unique.`,
          column.name
        );
      }
      if (change.mandatory !== undefined) column.mandatory = change.mandatory;
      if (change.unique !== undefined) column.unique = change.unique;
      if (change.indexed !== undefined) column.indexed = change.indexed;
      if (change.newName !== undefined && change.newName.trim() !== column.name) {
        const newName = change.newName.trim();
        const nameIssues = columnNameIssues(newName, [...path, 'newName'], apptable);
        if (nameIssues.length) issues.push(...nameIssues);
        else if (find(newName) && find(newName) !== column) {
          issues.push(issue([...path, 'newName'], 'validation.msg.datatable.column.name.duplicate', `The column \`${newName}\` exists already.`));
        } else if (await datatableHasData(tx, before, column.name)) {
          throw new DomainRuleError(
            'error.msg.datatable.column.has.data.cannot.be.renamed',
            `Column \`${column.name}\` holds values; renaming it needs a migration (BR-EXT-02).`,
            column.name
          );
        } else {
          column.name = newName;
        }
      }
    }

    const hasData = (payload.addColumns ?? []).some((c) => c.mandatory) ? await datatableHasData(tx, before) : false;
    for (const [i, raw] of (payload.addColumns ?? []).entries()) {
      const { column, issues: columnIssues } = readColumn(raw, ['addColumns', i], apptable);
      issues.push(...columnIssues);
      if (!column) continue;
      if (find(column.name)) {
        issues.push(issue(['addColumns', i, 'name'], 'validation.msg.datatable.column.name.duplicate', `The column \`${column.name}\` exists already.`));
        continue;
      }
      if (column.mandatory && hasData) {
        throw new DomainRuleError(
          'error.msg.datatable.column.mandatory.on.non.empty.datatable',
          `Datatable \`${before.name}\` holds entries, so a new column cannot be mandatory.`,
          column.name
        );
      }
      columns.push(column);
    }
    for (const name of reservedNames(apptable)) {
      if (apptable !== before.apptable && columns.some((c) => c.name.toLowerCase() === name)) {
        issues.push(issue(['apptableName'], 'validation.msg.datatable.column.name.reserved', `Column \`${name}\` is reserved on ${apptable}.`));
      }
    }
    if (issues.length) throw invalid(issues);
    if (columns.length === 0) {
      throw new DomainRuleError('error.msg.datatable.must.keep.a.column', `Datatable \`${before.name}\` needs at least one column.`, before.name);
    }
    await checkMove(tx, before, apptable, subType);

    const after: Datatable = { ...before, apptable, ...(subType ? { entitySubType: subType } : {}), columns };
    if (!subType) delete after.entitySubType;
    if (canonicalJson(view(after)) !== canonicalJson(view(before))) {
      await saveDefinition(tx, before, after);
      audit({ entity: 'datatable', entityId: before.id, before: view(before), after: view(after) });
    }
    return { result: { resourceIdentifier: before.name }, entity: 'datatable', entityId: before.id };
  }
});

// ---------------------------------------------------------------------------------------------
// DELETE_DATATABLE, REGISTER_DATATABLE, DEREGISTER_DATATABLE

export const deleteDatatable = defineCommand({
  type: 'DELETE_DATATABLE',
  permission: 'DELETE_DATATABLE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ datatableName: z.string().min(1) }).strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockDatatable(tx, payload.datatableName);
    if (before.systemDefined) {
      throw new DomainRuleError('error.msg.datatable.system.defined.cannot.be.deleted', `Datatable \`${before.name}\` is system-defined.`, before.name);
    }
    if (await datatableHasData(tx, before)) {
      throw new DomainRuleError('error.msg.non.empty.datatable.cannot.be.deleted', `Datatable \`${before.name}\` holds entries.`, before.name);
    }
    await tx.execute('DELETE FROM datatable WHERE name = $1', [before.name]);
    await publishSchema(tx, APP_TABLES[before.apptable].entity);
    audit({ entity: 'datatable', entityId: before.id, before: view(before) });
    return { result: { resourceIdentifier: before.name }, entity: 'datatable', entityId: before.id };
  }
});

export const registerDatatable = defineCommand({
  type: 'REGISTER_DATATABLE',
  permission: 'REGISTER_DATATABLE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({ datatableName: z.string().min(1), apptableName, entitySubType, category: z.number().int().optional() })
    .strict()
    .superRefine((v, ctx) => subTypeIssues(v.apptableName, v.entitySubType).forEach((x) => ctx.addIssue(x))),
  async handle({ tx, payload, audit }) {
    const before = await lockDatatable(tx, payload.datatableName);
    if (before.registered) {
      throw new DomainRuleError('error.msg.datatable.already.registered', `Datatable \`${before.name}\` is registered already.`, before.name);
    }
    const subType = payload.entitySubType ?? undefined;
    await checkMove(tx, before, payload.apptableName, subType);
    const after: Datatable = { ...before, apptable: payload.apptableName, registered: true, ...(subType ? { entitySubType: subType } : {}) };
    if (!subType) delete after.entitySubType;
    await saveDefinition(tx, before, after);
    audit({ entity: 'datatable', entityId: before.id, before: view(before), after: view(after) });
    return { result: { resourceIdentifier: before.name }, entity: 'datatable', entityId: before.id };
  }
});

export const deregisterDatatable = defineCommand({
  type: 'DEREGISTER_DATATABLE',
  permission: 'DEREGISTER_DATATABLE',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ datatableName: z.string().min(1) }).strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockDatatable(tx, payload.datatableName);
    if (!before.registered) throw datatableNotFound(payload.datatableName);
    if (before.systemDefined) {
      throw new DomainRuleError('error.msg.datatable.system.defined.cannot.be.deregistered', `Datatable \`${before.name}\` is system-defined.`, before.name);
    }
    const after = { ...before, registered: false };
    await saveDefinition(tx, before, after);
    audit({ entity: 'datatable', entityId: before.id, before: view(before), after: view(after) });
    return { result: { resourceIdentifier: before.name }, entity: 'datatable', entityId: before.id };
  }
});

export const DATATABLE_COMMANDS = [createDatatable, updateDatatable, deleteDatatable, registerDatatable, deregisterDatatable] as const;
