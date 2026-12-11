/**
 * The Attributes kernel area's published surface (ADR-011; boundaries/contracts-only): typed custom
 * fields in place of Fineract datatables (05-modules/extensibility-datatables.md).
 *
 * - Importing this module registers the datatable definition commands with the command bus.
 * - Entity areas (clients now, loans in P2) write their rows inside their own commands with
 *   `applyEntry`, `checkUnique` and `checkDocument`, and read them with `entryOf`.
 * - `read*` functions are for code outside a command (API GET routes); each runs under the kernel role.
 * - BR-EXT-03: attribute values are never used in financial calculations.
 */

import './register.js';
import { kernelRead } from '../read.js';
import { findDatatable, listDatatables, queryEntries, type Datatable, type QueriedEntry } from './model.js';

export {
  APP_TABLE_NAMES,
  APP_TABLES,
  COLUMN_TYPES,
  datatableNotFound,
  entryOf,
  findDatatable,
  getRegisteredDatatable,
  promotedColumns,
  queryEntries,
  splitEntry,
  type AppTable,
  type AppTableName,
  type AttributeEntity,
  type ColumnType,
  type Datatable,
  type DatatableColumn,
  type QueriedEntry
} from './model.js';
export {
  applyEntry,
  checkDocument,
  checkUnique,
  entryNotFound,
  type ApplyEntryInput,
  type ApplyEntryResult,
  type AttributesDocument,
  type Entry as DatatableEntry,
  type EntryMode
} from './entries.js';
export { DATATABLE_COMMANDS, SYSTEM_COLUMNS } from './definitions.js';
export { canonicalJson, entitySchema, MAX_ATTRIBUTES_BYTES } from './schema.js';

/** Registered datatables, optionally of one application table. */
export const readDatatables = (tenantKey: string, apptable?: string): Promise<Datatable[]> => kernelRead(tenantKey, (tx) => listDatatables(tx, apptable));

/** A registered datatable, or undefined. */
export const readDatatable = (tenantKey: string, name: string): Promise<Datatable | undefined> =>
  kernelRead(tenantKey, async (tx) => {
    const found = await findDatatable(tx, name);
    return found?.registered ? found : undefined;
  });

export const readDatatableQuery = (tenantKey: string, datatable: Datatable, column: string, value: unknown, limit: number): Promise<QueriedEntry[]> =>
  kernelRead(tenantKey, (tx) => queryEntries(tx, datatable, column, value, limit));
