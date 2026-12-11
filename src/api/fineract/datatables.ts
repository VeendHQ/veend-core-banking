/**
 * `/datatables` (Extensibility, 05-modules/extensibility-datatables.md §6; Fineract DatatablesApiResource).
 *
 * - Definitions: `GET/POST /datatables`, `GET/PUT/DELETE /datatables/{name}`,
 *   `POST /datatables/register/{name}/{apptable}`, `POST /datatables/deregister/{name}`. They are rows and
 *   JSON Schemas, not tables; the shapes are Fineract's.
 * - Entries (one-to-one): `GET/POST/PUT/DELETE /datatables/{name}/{apptableId}`; the datatable's
 *   application table picks the entity: clients and loans (compat L10, `loandata`); loan products return
 *   404 for their id until they take attributes. Reading needs the entity's READ_ permission, writing its UPDATE_ one
 *   (spec §10), not Fineract's per-datatable codes.
 * - `GET /datatables/{name}/query?columnFilter=&valueFilter=&resultColumns=` searches indexed or unique
 *   columns (FR-EXT-03). [A version] Fineract 1.9 added a POST form with a filter body; it waits for D12.
 * - Values: dates are read with `dateFormat`/`locale` here, before the command; decimals with `locale`.
 *   Out, dates are `[y, m, d]`, date-times `[y, m, d, h, m, s]` and decimals numbers.
 * - Multi-row datatables are not offered (spec §3), so `/{name}/{apptableId}/{datatableId}` is not served.
 * [A version] Column header types follow Fineract on MySQL; the pinned release may differ (D12).
 */

import type { Request } from 'express';
import {
  APP_TABLES,
  entryOf,
  readDatatable,
  readDatatableQuery,
  readDatatables,
  type Datatable,
  type DatatableColumn,
  type QueriedEntry
} from '../../kernel/attributes/contract.js';
import { readClient } from '../../kernel/clients/contract.js';
import { readLoanAttributes, readLoanDatatableQuery } from '../../capabilities/lending/contract.js';
import { hasPermission } from '../../platform/iam/permissions.js';
import { commandBus } from '../../platform/commands/index.js';
import type { RouteSpec } from './access.js';
import { commandRoute, sendCommandOutcome } from './commands.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { notFound, parameterError, unAuthenticated, unAuthorized, validationErrors } from './errors.js';
import { commandInput, idParam, queryFlag, queryText, tenantKeyOf } from './inputs.js';
import { fineractDate } from './serializers.js';
import { FineractRequest, parseDecimalWithLocale } from './validation.js';

// ---------------------------------------------------------------------------------------------
// Serializers

export interface ColumnHeaderData {
  columnName: string;
  columnType: string;
  columnLength: number;
  columnDisplayType: string;
  isColumnNullable: boolean;
  isColumnPrimaryKey: boolean;
  isColumnUnique: boolean;
  isColumnIndexed: boolean;
  columnValues: unknown[];
}

const HEADER_TYPES: Record<DatatableColumn['type'], [string, string]> = {
  String: ['VARCHAR', 'STRING'],
  Text: ['TEXT', 'TEXT'],
  Number: ['INT', 'INTEGER'],
  Decimal: ['DECIMAL', 'DECIMAL'],
  Boolean: ['BOOLEAN', 'BOOLEAN'],
  Date: ['DATE', 'DATE'],
  DateTime: ['DATETIME', 'DATETIME']
};

function idHeader(datatable: Datatable): ColumnHeaderData {
  return {
    columnName: APP_TABLES[datatable.apptable].idColumn,
    columnType: 'BIGINT',
    columnLength: 0,
    columnDisplayType: 'INTEGER',
    isColumnNullable: false,
    isColumnPrimaryKey: true,
    isColumnUnique: true,
    isColumnIndexed: true,
    columnValues: []
  };
}

export function columnHeader(column: DatatableColumn): ColumnHeaderData {
  const [columnType, columnDisplayType] = HEADER_TYPES[column.type];
  return {
    columnName: column.name,
    columnType,
    columnLength: column.type === 'String' ? (column.length ?? 0) : 0,
    columnDisplayType,
    isColumnNullable: !column.mandatory,
    isColumnPrimaryKey: false,
    isColumnUnique: column.unique,
    isColumnIndexed: column.indexed,
    columnValues: []
  };
}

export interface DatatableData {
  applicationTableName: string;
  registeredTableName: string;
  entitySubType?: string;
  columnHeaderData: ColumnHeaderData[];
}

export function datatableData(datatable: Datatable): DatatableData {
  return {
    applicationTableName: datatable.apptable,
    registeredTableName: datatable.name,
    ...(datatable.entitySubType ? { entitySubType: datatable.entitySubType } : {}),
    columnHeaderData: [idHeader(datatable), ...datatable.columns.map(columnHeader)]
  };
}

/** A stored value as Fineract renders it. */
export function outputValue(column: DatatableColumn, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  switch (column.type) {
    case 'Date':
      return fineractDate(value as string);
    case 'DateTime': {
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value as string);
      return m ? m.slice(1).map(Number) : value;
    }
    case 'Decimal':
      return Number(value);
    default:
      return value;
  }
}

/** One row as `{ <idColumn>: id, <column>: value | null, ... }`. */
export function entryRow(datatable: Datatable, id: number, entry: Record<string, unknown>, columns?: readonly string[]): Record<string, unknown> {
  const idColumn = APP_TABLES[datatable.apptable].idColumn;
  const row: Record<string, unknown> = {};
  if (!columns || columns.includes(idColumn)) row[idColumn] = id;
  for (const column of datatable.columns) {
    if (!columns || columns.includes(column.name)) row[column.name] = outputValue(column, entry[column.name]);
  }
  return row;
}

/** Fineract's generic result set: column headers, then each row as an array in the same order. */
export function genericResultSet(datatable: Datatable, rows: Array<{ id: number; entry: Record<string, unknown> }>) {
  return {
    columnHeaders: [idHeader(datatable), ...datatable.columns.map(columnHeader)],
    data: rows.map(({ id, entry }) => ({ row: [id, ...datatable.columns.map((c) => outputValue(c, entry[c.name]))] }))
  };
}

// ---------------------------------------------------------------------------------------------
// Values in

const ISO_DATETIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * A datatable row from a Fineract body: `dateFormat`/`locale` taken out, Date columns read with them,
 * numbers with the locale, booleans from "true"/"false". Other keys pass through for the command to
 * keep or refuse (BR-EXT-01). Values that cannot be read pass through too, and fail the column check.
 */
export function entryData(datatable: Datatable, raw: Record<string, unknown>, defaults: { dateFormat?: unknown; locale?: unknown } = {}): Record<string, unknown> {
  const dateFormat = raw.dateFormat ?? defaults.dateFormat;
  const locale = raw.locale ?? defaults.locale;
  const columns = new Map(datatable.columns.map((c) => [c.name, c]));
  const request = new FineractRequest({ ...raw, dateFormat, locale });
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'dateFormat' || key === 'locale') continue;
    const column = columns.get(key);
    if (!column || value === null || value === '') {
      data[key] = value;
      continue;
    }
    switch (column.type) {
      case 'Date':
        data[key] = request.date(key) ?? value;
        break;
      case 'DateTime': {
        const m = typeof value === 'string' ? ISO_DATETIME.exec(value.trim()) : null;
        data[key] = m ? `${m[1]}T${m[2]}:${m[3]}:${m[4] ?? '00'}` : value;
        break;
      }
      case 'Number':
      case 'Decimal': {
        const text = typeof value === 'string' ? parseDecimalWithLocale(value, typeof locale === 'string' && locale ? locale : 'en') : undefined;
        const plain = typeof value === 'number' ? String(value) : text;
        if (plain === undefined) data[key] = value;
        else if (column.type === 'Number') data[key] = /^-?\d+$/.test(plain) ? Number(plain) : value;
        else data[key] = plain;
        break;
      }
      case 'Boolean':
        data[key] = value === 'true' ? true : value === 'false' ? false : value;
        break;
      default:
        data[key] = value;
    }
  }
  request.throwIfErrors();
  return data;
}

/**
 * The `datatables` array of POST/PUT /clients with each row's values read as `entryData` does. A
 * datatable that does not exist passes through: the command answers 404 for it.
 */
export async function datatablesInput(req: Request, tables: unknown): Promise<unknown> {
  if (!Array.isArray(tables)) return tables;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const out: unknown[] = [];
  for (const table of tables) {
    const t = table as { registeredTableName?: unknown; data?: unknown };
    if (!t || typeof t !== 'object' || typeof t.registeredTableName !== 'string' || !t.data || typeof t.data !== 'object' || Array.isArray(t.data)) {
      out.push(table);
      continue;
    }
    const datatable = await readDatatable(tenantKeyOf(req), t.registeredTableName);
    out.push(datatable ? { ...t, data: entryData(datatable, t.data as Record<string, unknown>, body) } : table);
  }
  return out;
}

/** BR-EXT-01: only OAuth2 callers may ask for `strict`. */
export const strictRequested = (req: Request): boolean => queryFlag(req, 'strict') && req.principal?.via === 'BEARER';

// ---------------------------------------------------------------------------------------------
// Entities behind application tables

interface EntityAdapter {
  readPermission: string;
  /** The entity's row: its attributes and promoted columns, or undefined. */
  read(tenantKey: string, id: number): Promise<{ attributes: Record<string, unknown>; tableColumns: Record<string, unknown> } | undefined>;
  notFound(id: number | string): ReturnType<typeof notFound>;
  /** The entry commands and the input key that names the entity. */
  commands?: { create: string; update: string; delete: string; idKey: string };
  /** `/query` against the entity's table, when it is not the kernel's. */
  query?: (tenantKey: string, datatable: Datatable, column: string, value: unknown, limit: number) => Promise<QueriedEntry[]>;
}

const ENTITIES: Record<Datatable['apptable'], EntityAdapter> = {
  m_client: {
    readPermission: 'READ_CLIENT',
    read: async (tenantKey, id) => {
      const client = await readClient(tenantKey, id);
      return client ? { attributes: client.attributes, tableColumns: { email: client.emailAddress } } : undefined;
    },
    notFound: (id) => notFound('error.msg.client.id.invalid', `Client with identifier ${id} does not exist`, id),
    commands: { create: 'CREATE_CLIENT_DATATABLE_ENTRY', update: 'UPDATE_CLIENT_DATATABLE_ENTRY', delete: 'DELETE_CLIENT_DATATABLE_ENTRY', idKey: 'clientId' }
  },
  // Loan rows live on the lending capability's `loan` table (compat L10: PUT /datatables/loandata/{loanId}).
  m_loan: {
    readPermission: 'READ_LOAN',
    read: async (tenantKey, id) => {
      const attributes = await readLoanAttributes(tenantKey, id);
      return attributes ? { attributes, tableColumns: {} } : undefined;
    },
    notFound: (id) => notFound('error.msg.loan.id.invalid', `Loan with identifier ${id} does not exist`, id),
    commands: { create: 'CREATE_LOAN_DATATABLE_ENTRY', update: 'UPDATE_LOAN_DATATABLE_ENTRY', delete: 'DELETE_LOAN_DATATABLE_ENTRY', idKey: 'loanId' },
    query: readLoanDatatableQuery
  },
  // Loan products have no attributes yet: no id exists.
  m_product_loan: {
    readPermission: 'READ_LOANPRODUCT',
    read: async () => undefined,
    notFound: (id) => notFound('error.msg.loanproduct.id.invalid', `Loan product with identifier ${id} does not exist`, id)
  }
};

const datatableNotFound = (name: string) => notFound('error.msg.datatable.not.found', `Datatable \`${name}\` does not exist.`, name);

async function registered(req: Request): Promise<Datatable> {
  const name = req.params.datatable;
  const datatable = await readDatatable(tenantKeyOf(req), name);
  if (!datatable) throw datatableNotFound(name);
  return datatable;
}

function requirePermission(req: Request, code: string): void {
  if (!req.principal) throw unAuthenticated();
  if (!hasPermission(req.principal.permissions, code)) throw unAuthorized(`User has no authority to: ${code}`);
}

const entityId = (req: Request, adapter: EntityAdapter) => idParam(req, 'apptableId', adapter.notFound);

function entryWrite(method: 'post' | 'put' | 'delete', verb: 'create' | 'update' | 'delete'): RouteSpec {
  return {
    method,
    path: '/:datatable/:apptableId',
    // The command checks the entity's UPDATE_ permission.
    access: 'authenticated',
    handler: async (req, res) => {
      if (!req.principal) throw unAuthenticated();
      const datatable = await registered(req);
      const adapter = ENTITIES[datatable.apptable];
      const id = entityId(req, adapter);
      if (!adapter.commands) throw adapter.notFound(id);
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
      const input = {
        [adapter.commands.idKey]: id,
        datatable: datatable.name,
        data: verb === 'delete' ? {} : entryData(datatable, body),
        ...(strictRequested(req) ? { strict: true } : {})
      };
      const outcome = await commandBus.execute(adapter.commands[verb], input, {
        principal: req.principal,
        idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER)
      });
      sendCommandOutcome(res, outcome);
    }
  };
}

function queryValue(column: DatatableColumn, raw: string): unknown {
  switch (column.type) {
    case 'Number':
      return /^-?\d+$/.test(raw) ? Number(raw) : raw;
    case 'Decimal':
      return parseDecimalWithLocale(raw, 'en') ?? raw;
    case 'Boolean':
      return raw.toLowerCase() === 'true';
    default:
      return raw;
  }
}

const QUERY_LIMIT = 1000;

// ---------------------------------------------------------------------------------------------
// Routes

const DEFINITION_FIELDS = ['datatableName', 'apptableName', 'entitySubType', 'multiRow', 'columns'];
const UPDATE_FIELDS = ['apptableName', 'entitySubType', 'addColumns', 'changeColumns', 'dropColumns'];

export const DATATABLE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_DATATABLE' },
    handler: async (req, res) => {
      const list = await readDatatables(tenantKeyOf(req), queryText(req, 'apptable'));
      res.json(list.map(datatableData));
    }
  },
  commandRoute({
    method: 'post',
    path: '/',
    command: 'CREATE_DATATABLE',
    input: (req) => commandInput(req, { supported: DEFINITION_FIELDS })
  }),
  commandRoute({
    method: 'post',
    path: '/register/:datatable/:apptable',
    command: 'REGISTER_DATATABLE',
    input: (req) =>
      commandInput(req, { supported: ['entitySubType', 'category'], extra: { datatableName: req.params.datatable, apptableName: req.params.apptable } })
  }),
  commandRoute({
    method: 'post',
    path: '/deregister/:datatable',
    command: 'DEREGISTER_DATATABLE',
    input: (req) => commandInput(req, { supported: [], extra: { datatableName: req.params.datatable } })
  }),
  {
    method: 'get',
    path: '/:datatable',
    access: { permission: 'READ_DATATABLE' },
    handler: async (req, res) => {
      res.json(datatableData(await registered(req)));
    }
  },
  commandRoute({
    method: 'put',
    path: '/:datatable',
    command: 'UPDATE_DATATABLE',
    input: (req) => commandInput(req, { supported: UPDATE_FIELDS, extra: { datatableName: req.params.datatable } })
  }),
  commandRoute({
    method: 'delete',
    path: '/:datatable',
    command: 'DELETE_DATATABLE',
    input: (req) => ({ datatableName: req.params.datatable })
  }),
  {
    method: 'get',
    path: '/:datatable/query',
    access: 'authenticated',
    handler: async (req, res) => {
      const datatable = await registered(req);
      const adapter = ENTITIES[datatable.apptable];
      requirePermission(req, adapter.readPermission);
      const idColumn = APP_TABLES[datatable.apptable].idColumn;
      const columnFilter = queryText(req, 'columnFilter');
      const valueFilter = queryText(req, 'valueFilter');
      const errors = [];
      if (!columnFilter) errors.push(parameterError('validation.msg.datatable.columnFilter.cannot.be.blank', 'The parameter `columnFilter` is mandatory.', 'columnFilter'));
      if (!valueFilter) errors.push(parameterError('validation.msg.datatable.valueFilter.cannot.be.blank', 'The parameter `valueFilter` is mandatory.', 'valueFilter'));
      const column = datatable.columns.find((c) => c.name === columnFilter);
      if (columnFilter && (!column || !(column.indexed || column.unique))) {
        // BR-EXT-05: only columns flagged indexed (or unique) are searchable.
        errors.push(
          parameterError('validation.msg.datatable.columnFilter.not.searchable', `Column \`${columnFilter}\` is not an indexed column of \`${datatable.name}\`.`, 'columnFilter', columnFilter)
        );
      }
      const wanted = queryText(req, 'resultColumns')?.split(',').map((c) => c.trim()).filter(Boolean);
      const known = new Set([idColumn, ...datatable.columns.map((c) => c.name)]);
      for (const name of wanted ?? []) {
        if (!known.has(name)) errors.push(parameterError('validation.msg.datatable.resultColumns.unknown', `\`${name}\` is not a column of \`${datatable.name}\`.`, 'resultColumns', name));
      }
      if (errors.length) throw validationErrors(errors);
      const rows = await (adapter.query ?? readDatatableQuery)(tenantKeyOf(req), datatable, column!.name, queryValue(column!, valueFilter!), QUERY_LIMIT);
      res.json(rows.map(({ id, entry }) => entryRow(datatable, id, entry, wanted)));
    }
  },
  {
    method: 'get',
    path: '/:datatable/:apptableId',
    access: 'authenticated',
    handler: async (req, res) => {
      const datatable = await registered(req);
      const adapter = ENTITIES[datatable.apptable];
      requirePermission(req, adapter.readPermission);
      const id = entityId(req, adapter);
      const entity = await adapter.read(tenantKeyOf(req), id);
      if (!entity) throw adapter.notFound(id);
      const entry = entryOf(datatable, entity.attributes, entity.tableColumns);
      const rows = entry ? [{ id, entry }] : [];
      if (queryFlag(req, 'genericResultSet')) res.json(genericResultSet(datatable, rows));
      else res.json(rows.map((r) => entryRow(datatable, r.id, r.entry)));
    }
  },
  entryWrite('post', 'create'),
  entryWrite('put', 'update'),
  entryWrite('delete', 'delete')
];
