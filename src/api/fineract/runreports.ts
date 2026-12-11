/**
 * Reports over Fineract's `/runreports` mechanism (05-modules/accounting.md FR-ACC-07).
 *
 * `GET /runreports/TrialBalance` [A stock report name: Fineract's own trial balance is a Pentaho report,
 * so the name and columns are ours until D12 pins the version and the reports LendLot runs]:
 *
 * - Parameters as Fineract passes report parameters: `R_endDate` (the as-of date, inclusive; `yyyy-MM-dd`,
 *   default the business date), `R_officeId` (that office and the offices under it; default all) and
 *   `R_currencyCode` (default all).
 * - One row per detail account with a balance: its closing balance on the debit or the credit side, so the
 *   two columns add up to the same total per currency (BR-ACC-08).
 * - The answer is Fineract's GenericResultsetData (`columnHeaders`, `data[].row`); with
 *   `genericResultSet=false`, one object per row.
 * - Needs READ_TRIALBALANCE (ALL_FUNCTIONS_READ covers it).
 */

import type { Request } from 'express';
import { readTrialBalance, type TrialBalanceRow } from '../../kernel/accounting/contract.js';
import { readBusinessDate } from '../../platform/business-date/index.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { parameterErrorWithValue, validationErrors } from './errors.js';
import { glAccountTypeOption } from './glaccounts.js';
import { queryId, queryText, tenantKeyOf } from './inputs.js';

const RESOURCE = 'report';

interface ColumnHeader {
  columnName: string;
  columnType: 'BIGINT' | 'VARCHAR' | 'DECIMAL';
  columnDisplayType: 'INTEGER' | 'STRING' | 'DECIMAL';
  isColumnNullable: boolean;
  isColumnPrimaryKey: boolean;
  columnValues: never[];
}

const column = (columnName: string, columnType: ColumnHeader['columnType']): ColumnHeader => ({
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

function endDate(req: Request): string | undefined {
  const value = queryText(req, 'R_endDate');
  if (value === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw validationErrors([
      parameterErrorWithValue(`validation.msg.${RESOURCE}.R_endDate.invalid.date.format`, 'The parameter `R_endDate` must be a date in yyyy-MM-dd format.', 'R_endDate', value)
    ]);
  }
  return value;
}

export const RUNREPORT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/TrialBalance',
    access: { permission: 'READ_TRIALBALANCE' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const asOf = endDate(req) ?? (await withTenantTx(tenantKey, (tx) => readBusinessDate(tx)));
      const officeId = queryId(req, RESOURCE, 'R_officeId');
      const currency = queryText(req, 'R_currencyCode');
      const rows = trialBalanceRows(
        await readTrialBalance(tenantKey, { asOf, ...(officeId !== undefined ? { officeId } : {}), ...(currency !== undefined ? { currency } : {}) })
      );
      if (queryText(req, 'genericResultSet') === 'false') {
        res.json(rows.map((row) => Object.fromEntries(TRIAL_BALANCE_COLUMNS.map((c, i) => [c.columnName, row[i]]))));
        return;
      }
      res.json({ columnHeaders: TRIAL_BALANCE_COLUMNS, data: rows.map((row) => ({ row })) });
    }
  }
];
