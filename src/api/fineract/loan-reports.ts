/**
 * The loan reports veend-tenant reads positionally through `/runreports` (compat R1-R3; reporting.md
 * FR-RPT-03/04), served from the COB snapshot by the lending capability. Mounted under `/runreports` next
 * to the kernel's reports (runreports.ts) when the profile enables lending.
 */

import { readBusinessDate } from '../../platform/business-date/index.js';
import {
  ACTIVE_LOANS_SUMMARY_COLUMNS,
  AGING_DETAIL_COLUMNS,
  readActiveLoansSummary,
  readAgingDetail,
  type ReportSource
} from '../../capabilities/lending/contract.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { parameterErrorWithValue, validationErrors } from './errors.js';
import { queryText, tenantKeyOf } from './inputs.js';
import { column, idOrAll, missing, RESOURCE, sendResultset, type ColumnHeader } from './runreports.js';

const AGING_DETAIL_HEADERS = AGING_DETAIL_COLUMNS.map((name, i) =>
  column(name, i >= 5 && i <= 11 ? 'DECIMAL' : i === 12 ? 'BIGINT' : 'VARCHAR')
);

const ACTIVE_LOANS_SUMMARY_HEADERS = ACTIVE_LOANS_SUMMARY_COLUMNS.map((name, i) => {
  const type: ColumnHeader['columnType'] = i <= 1 || i === 21 ? 'VARCHAR' : i <= 4 ? 'BIGINT' : 'DECIMAL';
  return { ...column(name, type), isColumnNullable: [8, 12, 16, 20, 21].includes(i) };
});

const reportMeta = (name: string, source: ReportSource): Record<string, unknown> => ({ report: name, definition: 'fineract-1.9-stock', ...source });

export const LOAN_REPORT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    // Express matches the encoded path: GET /runreports/Aging%20Detail.
    path: '/Aging%20Detail',
    access: { permission: 'READ_AGINGDETAIL' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const officeId = idOrAll(req, 'R_officeId');
      const businessDate = await withTenantTx(tenantKey, (tx) => readBusinessDate(tx));
      const report = await readAgingDetail(tenantKey, { officeId, businessDate });
      sendResultset(req, res, AGING_DETAIL_HEADERS, report.rows, reportMeta('Aging Detail', report.meta));
    }
  },
  {
    method: 'get',
    path: '/ActiveLoansSummary',
    access: { permission: 'READ_ACTIVELOANSSUMMARY' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const officeId = idOrAll(req, 'R_officeId');
      const parType = queryText(req, 'R_parType');
      if (parType === undefined) throw missing('R_parType');
      if (!/^-?\d{1,9}$/.test(parType)) {
        throw validationErrors([parameterErrorWithValue(`validation.msg.${RESOURCE}.R_parType.invalid`, 'The parameter `R_parType` must be a number.', 'R_parType', parType)]);
      }
      const currency = queryText(req, 'R_currencyId') ?? '-1';
      const params = {
        officeId,
        currency,
        parType: Number(parType),
        productId: idOrAll(req, 'R_loanProductId', -1),
        loanOfficerId: idOrAll(req, 'R_loanOfficerId', -1),
        fundId: idOrAll(req, 'R_fundId', -1),
        loanPurposeId: idOrAll(req, 'R_loanPurposeId', -1)
      };
      const businessDate = await withTenantTx(tenantKey, (tx) => readBusinessDate(tx));
      const report = await readActiveLoansSummary(tenantKey, { ...params, businessDate });
      sendResultset(req, res, ACTIVE_LOANS_SUMMARY_HEADERS, report.rows, reportMeta('ActiveLoansSummary', report.meta));
    }
  }
];
