/**
 * Datatable definitions and attribute schemas (05-modules/extensibility-datatables.md). A datatable is a
 * named group of typed columns on an application table; its values live in the entity's `attributes`
 * JSONB under the datatable's name (db/migrations/capability/kernel/0004_attributes.sql).
 */

import type { TxHandle } from '../../platform/tx/index.js';
import { EntityNotFoundError } from '../../platform/commands/errors.js';

/** Fineract's column types, as its datatable API names them. `Dropdown` waits for code values. */
export const COLUMN_TYPES = ['String', 'Number', 'Decimal', 'Boolean', 'Date', 'DateTime', 'Text'] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export interface DatatableColumn {
  name: string;
  type: ColumnType;
  /** String columns only. */
  length?: number;
  mandatory: boolean;
  unique: boolean;
  /** Searchable through the datatable query (FR-EXT-03); the entity's GIN index serves it. */
  indexed: boolean;
}

export type AppTableName = 'm_client' | 'm_loan' | 'm_product_loan';
export type AttributeEntity = 'client' | 'loan' | 'loan_product';

export interface AppTable {
  name: AppTableName;
  entity: AttributeEntity;
  /** Fineract's key column in a one-to-one datatable: the application table without `m_`, plus `_id`. */
  idColumn: string;
  /** The entity's table, once it exists: in the kernel schema, or the owning capability's (loan). */
  table?: string;
  /**
   * Datatable columns kept in a column of the entity's table instead of `attributes` (FR-EXT-05: the
   * `userdata` email is the client's email): datatable -> column -> table column.
   */
  promoted?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export const APP_TABLES: Readonly<Record<AppTableName, AppTable>> = {
  m_client: { name: 'm_client', entity: 'client', idColumn: 'client_id', table: 'client', promoted: { userdata: { email: 'email' } } },
  // The loan table is the lending capability's: only lending commands and reads reach it.
  m_loan: { name: 'm_loan', entity: 'loan', idColumn: 'loan_id', table: 'loan' },
  m_product_loan: { name: 'm_product_loan', entity: 'loan_product', idColumn: 'product_loan_id' }
};
export const APP_TABLE_NAMES = Object.keys(APP_TABLES) as AppTableName[];
export const ATTRIBUTE_ENTITIES: readonly AttributeEntity[] = ['client', 'loan', 'loan_product'];

export interface Datatable {
  /** Names the definition in the command log and audit; the API uses `name`. */
  id: number;
  name: string;
  apptable: AppTableName;
  entitySubType?: 'PERSON' | 'ENTITY';
  columns: DatatableColumn[];
  registered: boolean;
  systemDefined: boolean;
}

interface DatatableRow {
  id: string;
  name: string;
  apptable: AppTableName;
  entity_subtype: 'PERSON' | 'ENTITY' | null;
  columns: DatatableColumn[];
  registered: boolean;
  system_defined: boolean;
}

const toDatatable = (r: DatatableRow): Datatable => ({
  id: Number(r.id),
  name: r.name,
  apptable: r.apptable,
  ...(r.entity_subtype ? { entitySubType: r.entity_subtype } : {}),
  columns: r.columns,
  registered: r.registered,
  systemDefined: r.system_defined
});

const SELECT = 'SELECT id, name, apptable, entity_subtype, columns, registered, system_defined FROM datatable';

export function datatableNotFound(name: string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.datatable.not.found', `Datatable \`${name}\` does not exist.`, name);
}

/** A definition by name (case ignored, as the unique index), registered or not. */
export async function findDatatable(tx: TxHandle, name: string, options: { lock?: boolean } = {}): Promise<Datatable | undefined> {
  const [row] = await tx.query<DatatableRow>(`${SELECT} WHERE lower(name) = lower($1)${options.lock ? ' FOR UPDATE' : ''}`, [name]);
  return row ? toDatatable(row) : undefined;
}

/** A registered datatable, else 404 `error.msg.datatable.not.found`. */
export async function getRegisteredDatatable(tx: TxHandle, name: string): Promise<Datatable> {
  const found = await findDatatable(tx, name);
  if (!found?.registered) throw datatableNotFound(name);
  return found;
}

/** Registered datatables, by name; optionally of one application table. */
export async function listDatatables(tx: TxHandle, apptable?: string): Promise<Datatable[]> {
  const rows = await tx.query<DatatableRow>(`${SELECT} WHERE registered AND ($1::text IS NULL OR apptable = $1) ORDER BY name`, [apptable ?? null]);
  return rows.map(toDatatable);
}

/** Every definition of an entity, registered or not: the attribute schema covers them all. */
export async function definitionsOf(tx: TxHandle, entity: AttributeEntity): Promise<Datatable[]> {
  const apptables = APP_TABLE_NAMES.filter((a) => APP_TABLES[a].entity === entity);
  const rows = await tx.query<DatatableRow>(`${SELECT} WHERE apptable = ANY($1::text[]) ORDER BY name`, [apptables]);
  return rows.map(toDatatable);
}

export interface ActiveSchema {
  entity: AttributeEntity;
  version: number;
  schema: Record<string, unknown>;
}

export async function activeSchema(tx: TxHandle, entity: AttributeEntity): Promise<ActiveSchema> {
  const [row] = await tx.query<{ version: number; schema: Record<string, unknown> }>(
    'SELECT version, schema FROM attribute_schema WHERE entity = $1 AND active',
    [entity]
  );
  if (!row) throw new Error(`No active attribute schema for ${entity}`);
  return { entity, version: row.version, schema: row.schema };
}

/** Whether any entity holds a row of `datatable` (optionally: a value in `column`). */
export async function datatableHasData(tx: TxHandle, datatable: Datatable, column?: string): Promise<boolean> {
  const table = APP_TABLES[datatable.apptable].table;
  if (!table) return false;
  const [row] = await tx.query<{ found: boolean }>(
    column === undefined
      ? `SELECT EXISTS (SELECT 1 FROM ${table} WHERE jsonb_exists(attributes, $1)) AS found`
      : `SELECT EXISTS (SELECT 1 FROM ${table} WHERE jsonb_exists(attributes -> $1, $2)) AS found`,
    column === undefined ? [datatable.name] : [datatable.name, column]
  );
  return row.found;
}

/** Whether a row of `datatable` lacks `column` (before making it mandatory). */
export async function datatableHasRowWithout(tx: TxHandle, datatable: Datatable, column: string): Promise<boolean> {
  const table = APP_TABLES[datatable.apptable].table;
  if (!table) return false;
  const [row] = await tx.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ${table} WHERE jsonb_exists(attributes, $1) AND NOT jsonb_exists(attributes -> $1, $2)) AS found`,
    [datatable.name, column]
  );
  return row.found;
}

/** Whether two rows of `datatable` share a value in `column` (before making it unique). */
export async function datatableHasDuplicates(tx: TxHandle, datatable: Datatable, column: string): Promise<boolean> {
  const table = APP_TABLES[datatable.apptable].table;
  if (!table) return false;
  const [row] = await tx.query<{ found: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM ${table} WHERE jsonb_exists(attributes -> $1, $2)
                     GROUP BY attributes -> $1 -> $2 HAVING count(*) > 1) AS found`,
    [datatable.name, column]
  );
  return row.found;
}

/** The promoted columns of a datatable: column -> table column. */
export function promotedColumns(datatable: Pick<Datatable, 'name' | 'apptable'>): Readonly<Record<string, string>> {
  return APP_TABLES[datatable.apptable].promoted?.[datatable.name] ?? {};
}

/**
 * An entity's row of a datatable as callers see it: the object under its name in `attributes`, plus its
 * promoted columns from the entity's own columns. Undefined when the entity has no row.
 */
export function entryOf(
  datatable: Pick<Datatable, 'name' | 'apptable'>,
  attributes: Record<string, unknown>,
  tableColumns: Record<string, unknown>
): Record<string, unknown> | undefined {
  const stored = attributes[datatable.name];
  if (stored === undefined || stored === null || typeof stored !== 'object') return undefined;
  const entry: Record<string, unknown> = { ...(stored as Record<string, unknown>) };
  for (const [column, tableColumn] of Object.entries(promotedColumns(datatable))) {
    const value = tableColumns[tableColumn];
    if (value !== undefined && value !== null) entry[column] = value;
  }
  return entry;
}

/** Split a row into what goes in `attributes` and what goes in promoted table columns. */
export function splitEntry(
  datatable: Pick<Datatable, 'name' | 'apptable'>,
  entry: Record<string, unknown>
): { stored: Record<string, unknown>; tableColumns: Record<string, unknown> } {
  const promoted = promotedColumns(datatable);
  const stored: Record<string, unknown> = {};
  const tableColumns: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key in promoted) tableColumns[promoted[key]] = value;
    else stored[key] = value;
  }
  return { stored, tableColumns };
}

export interface QueriedEntry {
  id: number;
  entry: Record<string, unknown>;
}

/**
 * Entities whose row of `datatable` has `column` equal to `value` (FR-EXT-03), at most `limit`, by id.
 * The GIN index on `attributes` serves the containment test; promoted columns compare their table column.
 */
export async function queryEntries(tx: TxHandle, datatable: Datatable, column: string, value: unknown, limit: number): Promise<QueriedEntry[]> {
  const app = APP_TABLES[datatable.apptable];
  if (!app.table) return [];
  const promoted = promotedColumns(datatable);
  const select = Object.entries(promoted).map(([, t], i) => `, ${t} AS p${i}`).join('');
  const names = Object.keys(promoted);
  const where = column in promoted ? `${promoted[column]} = $2 AND jsonb_exists(attributes, $3)` : 'attributes @> $2::jsonb';
  const bind = column in promoted ? [limit, value as string, datatable.name] : [limit, JSON.stringify({ [datatable.name]: { [column]: value } })];
  const rows = await tx.query<Record<string, unknown> & { id: string; entry: Record<string, unknown> }>(
    `SELECT id, attributes -> '${datatable.name.replace(/'/g, "''")}' AS entry${select} FROM ${app.table} WHERE ${where} ORDER BY id LIMIT $1`,
    bind
  );
  return rows.map((r) => {
    const entry = { ...r.entry };
    names.forEach((c, i) => {
      if (r[`p${i}`] !== null && r[`p${i}`] !== undefined) entry[c] = r[`p${i}`];
    });
    return { id: Number(r.id), entry };
  });
}
