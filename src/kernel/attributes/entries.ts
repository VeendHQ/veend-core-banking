/**
 * Writing datatable values into an entity's attributes document (FR-EXT-02/04; §7 AttributeMerger).
 *
 * - A row of a one-to-one datatable is the object at `attributes[<datatable>]`. Create needs it absent,
 *   update and delete need it present, upsert (the `datatables` array on POST/PUT /clients) takes either.
 * - Values arrive canonical (the API layer read `dateFormat`/`locale`). `null` or '' clears a column.
 * - Keys the datatable does not define (BR-EXT-01): refused with 400 when the caller asked for `strict`,
 *   else kept under `attributes._legacy.<datatable>` and logged by name, never by value.
 * - The result is validated against the datatable's columns, then the whole document against the
 *   entity's active schema version (FR-EXT-02), then its size (BR-EXT-04, 413).
 */

import { ZodError, type ZodIssue } from 'zod';
import { CommandValidationError, DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import { AttributesTooLargeError } from '../../platform/commands/errors.js';
import type { TxHandle } from '../../platform/tx/index.js';
import log from '../../services/logger/index.js';
import { activeSchema, APP_TABLES, promotedColumns, splitEntry, type Datatable } from './model.js';
import { canonicalJson, documentErrors, entryIssues, MAX_ATTRIBUTES_BYTES } from './schema.js';

export type EntryMode = 'create' | 'update' | 'upsert' | 'delete';
export type AttributesDocument = Record<string, unknown>;
export type Entry = Record<string, unknown>;

export interface ApplyEntryInput {
  datatable: Datatable;
  /** The entity's current document. */
  attributes: AttributesDocument;
  /** The row as the caller sees it now, promoted columns included (undefined: no row). */
  current: Entry | undefined;
  /** The values sent (ignored for delete). */
  data: Record<string, unknown>;
  mode: EntryMode;
  /** BR-EXT-01: refuse unknown keys instead of keeping them under _legacy. */
  strict?: boolean;
  /** The id of the entity, for messages. */
  entityId: number;
}

export interface ApplyEntryResult {
  /** The row after the write, promoted columns included (undefined after delete). */
  entry: Entry | undefined;
  /** Changed columns and their new values (null when cleared). Empty when nothing changed. */
  changes: Record<string, unknown>;
  /** The document after the write, without promoted columns. */
  attributes: AttributesDocument;
  /** Promoted columns to set on the entity's table (null clears), by table column; only those written. */
  tableColumns: Record<string, unknown>;
  /** Keys kept under _legacy. */
  legacyKeys: string[];
}

export function entryNotFound(datatable: Datatable, entityId: number): EntityNotFoundError {
  // [A] Fineract's code for a missing one-to-one row is unverified (D12).
  return new EntityNotFoundError(
    'error.msg.datatable.entry.not.found',
    `Datatable \`${datatable.name}\` has no entry for ${APP_TABLES[datatable.apptable].idColumn} ${entityId}.`,
    datatable.name,
    entityId
  );
}

export function invalidEntry(datatable: Datatable, issues: ZodIssue[]): CommandValidationError {
  return new CommandValidationError(datatable.name, new ZodError(issues));
}

const isBlank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** Apply one write to a document. Pure apart from the warning log. */
export function applyEntry(input: ApplyEntryInput): ApplyEntryResult {
  const { datatable, attributes, current, data, mode, entityId } = input;
  if (mode === 'create' && current !== undefined) {
    // [A] Fineract's duplicate-row code is unverified (D12).
    throw new DomainRuleError(
      'error.msg.datatable.entry.duplicate',
      `Datatable \`${datatable.name}\` already has an entry for ${APP_TABLES[datatable.apptable].idColumn} ${entityId}.`,
      datatable.name,
      entityId
    );
  }
  if ((mode === 'update' || mode === 'delete') && current === undefined) throw entryNotFound(datatable, entityId);

  if (mode === 'delete') {
    const next = { ...attributes };
    delete next[datatable.name];
    const changes = Object.fromEntries(Object.keys(current ?? {}).map((k) => [k, null]));
    return { entry: undefined, changes, attributes: next, tableColumns: {}, legacyKeys: [] };
  }

  const columns = new Map(datatable.columns.map((c) => [c.name, c]));
  const known: Entry = {};
  const unknown: Entry = {};
  for (const [key, value] of Object.entries(data)) {
    if (columns.has(key)) known[key] = value;
    else unknown[key] = value;
  }
  const unknownKeys = Object.keys(unknown);
  if (unknownKeys.length && input.strict) {
    throw invalidEntry(
      datatable,
      unknownKeys.map((key) => ({
        code: 'custom',
        path: [key],
        message: `The parameter \`${key}\` is not a column of datatable \`${datatable.name}\`.`,
        params: { fineractCode: 'error.msg.parameter.unsupported' }
      }))
    );
  }

  const before = current ?? {};
  const entry: Entry = { ...before };
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(known)) {
    if (isBlank(value)) {
      if (key in entry) changes[key] = null;
      delete entry[key];
    } else {
      const v = typeof value === 'string' ? value.trim() : value;
      if (canonicalJson(entry[key]) !== canonicalJson(v)) changes[key] = v;
      entry[key] = v;
    }
  }
  const issues = entryIssues(datatable, entry);
  if (issues.length) throw invalidEntry(datatable, issues);

  const { stored } = splitEntry(datatable, entry);
  const tableColumns: Record<string, unknown> = {};
  for (const [column, tableColumn] of Object.entries(promotedColumns(datatable))) {
    if (column in changes) tableColumns[tableColumn] = changes[column];
  }
  let next: AttributesDocument = { ...attributes, [datatable.name]: stored };
  if (unknownKeys.length) {
    const legacy = (attributes._legacy as Record<string, Entry> | undefined) ?? {};
    next = { ...next, _legacy: { ...legacy, [datatable.name]: { ...(legacy[datatable.name] ?? {}), ...unknown } } };
    log.warn('Datatable values kept under _legacy (BR-EXT-01)', { datatable: datatable.name, entityId, keys: unknownKeys });
  }
  return { entry, changes, attributes: next, tableColumns, legacyKeys: unknownKeys };
}

/**
 * Check a document before it is stored: the entity's active schema (FR-EXT-02) and the size cap
 * (BR-EXT-04). A schema failure here is a bug (the entry was checked already), so it is not a 400.
 */
export async function checkDocument(tx: TxHandle, datatable: Datatable, document: AttributesDocument): Promise<void> {
  const bytes = Buffer.byteLength(JSON.stringify(document), 'utf8');
  if (bytes > MAX_ATTRIBUTES_BYTES) throw new AttributesTooLargeError(MAX_ATTRIBUTES_BYTES, bytes);
  const active = await activeSchema(tx, APP_TABLES[datatable.apptable].entity);
  const errors = documentErrors(active.schema, document);
  if (errors.length) {
    throw new Error(`Attributes do not satisfy ${active.entity} schema v${active.version}: ${errors.join('; ')}`);
  }
}

/**
 * Unique columns: no other entity may hold the same value. Takes an advisory lock per value so two
 * concurrent writes cannot both pass. [A] Fineract's code is unverified (D12).
 */
export async function checkUnique(tx: TxHandle, datatable: Datatable, entry: Entry | undefined, entityId: number, changed: readonly string[]): Promise<void> {
  const table = APP_TABLES[datatable.apptable].table;
  if (!table || !entry) return;
  for (const column of datatable.columns) {
    if (!column.unique || !changed.includes(column.name) || entry[column.name] === undefined) continue;
    const probe = { [datatable.name]: { [column.name]: entry[column.name] } };
    await tx.advisoryLock(`attribute:${table}:${datatable.name}:${column.name}:${canonicalJson(entry[column.name])}`);
    const [row] = await tx.query<{ id: string }>(`SELECT id FROM ${table} WHERE attributes @> $1::jsonb AND id <> $2 LIMIT 1`, [
      JSON.stringify(probe),
      entityId
    ]);
    if (row) {
      throw new DataIntegrityViolationError(
        `error.msg.${datatable.name}.${column.name}.duplicate`,
        `Another entry of datatable \`${datatable.name}\` has this \`${column.name}\`.`,
        column.name
      );
    }
  }
}
