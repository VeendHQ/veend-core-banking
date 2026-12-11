/**
 * Reports over Fineract's `/runreports` mechanism (05-modules/accounting.md FR-ACC-07; reporting.md
 * FR-RPT-02..04; cob-jobs.md §6).
 *
 * Every report answers Fineract's GenericResultsetData (`columnHeaders`, `data[].row`); with
 * `genericResultSet=false`, one object per row keyed by column name. Report parameters come as Fineract
 * passes them (`R_<name>`). `x-report-metadata` carries where the figures came from (FR-RPT-08) [Extension].
 *
 * Kernel (`RUNREPORT_ROUTES`, every profile):
 * - `TrialBalance` [A stock report name: Fineract's own trial balance is a Pentaho report, so the name
 *   and columns are ours until D12]: `R_endDate` (the as-of date, inclusive; `yyyy-MM-dd`, default the
 *   business date), `R_officeId` (that office and those under it; default all), `R_currencyCode`
 *   (default all). One row per detail account with a balance, on the debit or the credit side, so the two
 *   columns add up to the same total per currency (BR-ACC-08). Needs READ_TRIALBALANCE.
 * - `COBRunStatus` [Extension] (cob-jobs §6, as `/cobruns`): the tenant's COB runs, newest first;
 *   `R_fromDate`, `R_toDate` (`yyyy-MM-dd`). Needs READ_COB.
 *
 * Lending (`LOAN_REPORT_ROUTES` in loan-reports.ts), the compat reports veend-tenant reads positionally (R1-R3), from the
 * COB snapshot (src/capabilities/lending/loans/snapshots.ts):
 * - `Aging Detail` (`/runreports/Aging%20Detail?R_officeId=1`): the 15 stock columns. Needs READ_AGINGDETAIL.
 * - `ActiveLoansSummary` (`?R_officeId=&R_currencyId=&R_parType=&R_loanProductId=&R_loanOfficerId=&R_fundId=
 *   &R_loanPurposeId=`; `-1` means all): the 22 stock "Active Loans - Summary" columns. Needs
 *   READ_ACTIVELOANSSUMMARY.
 * - [A version] Fineract's report permission codes are `READ_<report name>`; ours are upper-case
 *   identifiers. Its error for a missing report parameter is not pinned; ours is a 400 naming it.
 */

import type { Request, Response } from 'express';
import { readTrialBalance, type TrialBalanceRow } from '../../kernel/accounting/contract.js';
import { readBusinessDate } from '../../platform/business-date/index.js';
import { listRuns } from '../../platform/cob/index.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { parameterError, parameterErrorWithValue, validationErrors } from './errors.js';
import { glAccountTypeOption } from './glaccounts.js';
import { queryId, queryText, tenantKeyOf } from './inputs.js';

export const RESOURCE = 'report';

export interface ColumnHeader {
  columnName: string;
  columnType: 'BIGINT' | 'VARCHAR' | 'DECIMAL';
  columnDisplayType: 'INTEGER' | 'STRING' | 'DECIMAL';
  isColumnNullable: boolean;
  isColumnPrimaryKey: boolean;
  columnValues: never[];
}

export const column = (columnName: string, columnType: ColumnHeader['columnType']): ColumnHeader => ({
  columnName,
  columnType,
  columnDisplayType: columnType === 'BIGINT' ? 'INTEGER' : columnType === 'VARCHAR' ? 'STRING' : 'DECIMAL',
  isColumnNullable: false,
  isColumnPrimaryKey: false,
  columnValues: []
});

const TRIAL_BALANCE_COLUMNS = [
  column('glAccountId', 'BIGINT'),
  column('glCode', 'VARCHAR'),
  column('glAccountName', 'VARCHAR'),
  column('glAccountType', 'VARCHAR'),
  column('currencyCode', 'VARCHAR'),
  column('debit', 'DECIMAL'),
  column('credit', 'DECIMAL')
];

/** A NUMERIC text as a JSON number at its own scale (exact for ledger amounts). */
const amount = (value: string): number => Number(value);

function trialBalanceRows(rows: readonly TrialBalanceRow[]): unknown[][] {
  return rows
    .filter((r) => Number(r.balance) !== 0)
    .map((r) => {
      const negative = r.balance.startsWith('-');
      const magnitude = amount(negative ? r.balance.slice(1) : r.balance);
      return [r.glAccountId, r.glCode, r.name, glAccountTypeOption(r.type).value, r.currencyCode, negative ? 0 : magnitude, negative ? magnitude : 0];
    });
}

export function dateParam(req: Request, name: string): string | undefined {
  const value = queryText(req, name);
  if (value === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw validationErrors([
      parameterErrorWithValue(`validation.msg.${RESOURCE}.${name}.invalid.date.format`, `The parameter \`${name}\` must be a date in yyyy-MM-dd format.`, name, value)
    ]);
  }
  return value;
}

export const missing = (name: string) =>
  validationErrors([parameterError(`validation.msg.${RESOURCE}.${name}.cannot.be.blank`, `The parameter \`${name}\` is mandatory.`, name)]);

/** A report id parameter: a positive id, or -1 for all (Fineract's convention); `fallback` when absent. */
export function idOrAll(req: Request, name: string, fallback?: number): number {
  const value = queryText(req, name);
  if (value === undefined) {
    if (fallback === undefined) throw missing(name);
    return fallback;
  }
  if (!/^(-1|[1-9]\d{0,15})$/.test(value)) {
    throw validationErrors([
      parameterErrorWithValue(`validation.msg.${RESOURCE}.${name}.invalid`, `The parameter \`${name}\` must be an id, or -1 for all.`, name, value)
    ]);
  }
  return Number(value);
}

/** Send rows as Fineract's GenericResultsetData, or one object per row with `genericResultSet=false`. */
export function sendResultset(req: Request, res: Response, columns: readonly ColumnHeader[], rows: readonly (readonly unknown[])[], meta?: Record<string, unknown>): void {
  if (meta) res.set('x-report-metadata', JSON.stringify({ ...meta, generatedAt: new Date().toISOString() }));
  if (queryText(req, 'genericResultSet') === 'false') {
    res.json(rows.map((row) => Object.fromEntries(columns.map((c, i) => [c.columnName, row[i]]))));
    return;
  }
  res.json({ columnHeaders: columns, data: rows.map((row) => ({ row })) });
}

const COB_RUN_STATUS_COLUMNS = [
  column('id', 'BIGINT'),
  column('cobDate', 'VARCHAR'),
  column('status', 'VARCHAR'),
  column('itemsTotal', 'BIGINT'),
  column('itemsDone', 'BIGINT'),
  column('itemsFailed', 'BIGINT'),
  column('startedAt', 'VARCHAR'),
  { ...column('finishedAt', 'VARCHAR'), isColumnNullable: true }
];

export const RUNREPORT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/TrialBalance',
    access: { permission: 'READ_TRIALBALANCE' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const asOf = dateParam(req, 'R_endDate') ?? (await withTenantTx(tenantKey, (tx) => readBusinessDate(tx)));
      const officeId = queryId(req, RESOURCE, 'R_officeId');
      const currency = queryText(req, 'R_currencyCode');
      const rows = trialBalanceRows(
        await readTrialBalance(tenantKey, { asOf, ...(officeId !== undefined ? { officeId } : {}), ...(currency !== undefined ? { currency } : {}) })
      );
      sendResultset(req, res, TRIAL_BALANCE_COLUMNS, rows);
    }
  },
  {
    method: 'get',
    path: '/COBRunStatus',
    access: { permission: 'READ_COB' },
    handler: async (req, res) => {
      const range = { from: dateParam(req, 'R_fromDate'), to: dateParam(req, 'R_toDate') };
      const runs = await withTenantTx(tenantKeyOf(req), (tx) => listRuns(tx, range));
      const rows = runs.map((r) => [r.id, r.cobDate, r.status, r.itemsTotal, r.itemsDone, r.itemsFailed, r.startedAt, r.finishedAt ?? null]);
      sendResultset(req, res, COB_RUN_STATUS_COLUMNS, rows);
    }
  }
];
