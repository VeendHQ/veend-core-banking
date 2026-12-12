/**
 * Credit risk's report through `/runreports` (ADR-011; writeoff-provisioning BR-WO-04a; regulatory-reporting
 * BR-REG-09), mounted next to the kernel's when the profile enables risk:
 *
 * - `LoanClassification` [Extension]: the classification snapshot's totals per class and currency, the
 *   figures PAR-by-class and the CBN 761 return take, and the same snapshot provisioning runs read.
 *   `R_asOf` (a COB date, `yyyy-MM-dd`; default the latest complete snapshot), `R_officeId` (that office
 *   and those under it; default all, -1 all), `R_exposureBasis` (TOTAL_OUTSTANDING_PRINCIPAL, the default;
 *   TOTAL_OUTSTANDING; PAST_DUE_ONLY): the `exposure` column is on that basis, and the basis is printed in
 *   the `x-report-metadata` header with the snapshot's date, so a return can never silently use another.
 *   Every class has a row for each currency in the snapshot, empty classes at zero. Needs
 *   READ_LOANCLASSIFICATION.
 */

import { readOffices } from '../../kernel/organisation/contract.js';
import { EXPOSURE_BASES, readClassificationClasses, readClassTotals, readLatestClassification, type ExposureBasis } from '../../capabilities/risk/contract.js';
import { DomainRuleError } from '../../platform/commands/errors.js';
import { Money } from '../../platform/money/index.js';
import type { RouteSpec } from './access.js';
import { parameterErrorWithValue, validationErrors } from './errors.js';
import { queryText, tenantKeyOf } from './inputs.js';
import { column, dateParam, idOrAll, RESOURCE, sendResultset } from './runreports.js';

const LOAN_CLASSIFICATION_COLUMNS = [
  column('classId', 'BIGINT'),
  column('className', 'VARCHAR'),
  column('minDaysPastDue', 'BIGINT'),
  column('maxDaysPastDue', 'BIGINT'),
  column('currencyCode', 'VARCHAR'),
  column('loanCount', 'BIGINT'),
  column('principalOutstanding', 'DECIMAL'),
  column('totalOutstanding', 'DECIMAL'),
  column('pastDue', 'DECIMAL'),
  column('exposure', 'DECIMAL')
];

const noSnapshot = (date: string) =>
  new DomainRuleError('error.msg.report.no.classification.snapshot.for.date', `There is no classification snapshot for ${date}`, date);

export const RISK_REPORT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/LoanClassification',
    access: { permission: 'READ_LOANCLASSIFICATION' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const basis = (queryText(req, 'R_exposureBasis') ?? 'TOTAL_OUTSTANDING_PRINCIPAL') as ExposureBasis;
      if (!(EXPOSURE_BASES as readonly string[]).includes(basis)) {
        throw validationErrors([
          parameterErrorWithValue(`validation.msg.${RESOURCE}.R_exposureBasis.invalid`, `The parameter \`R_exposureBasis\` must be one of ${EXPOSURE_BASES.join(', ')}.`, 'R_exposureBasis', basis)
        ]);
      }
      const asked = dateParam(req, 'R_asOf');
      const cobDate = await readLatestClassification(tenantKey, asked);
      if (asked !== undefined && cobDate !== asked) throw noSnapshot(asked);
      const officeId = idOrAll(req, 'R_officeId', -1);
      let officeIds: number[] | undefined;
      if (officeId !== -1) {
        const offices = await readOffices(tenantKey);
        const root = offices.find((o) => o.id === officeId);
        officeIds = root ? offices.filter((o) => o.hierarchy.startsWith(root.hierarchy)).map((o) => o.id) : [];
      }
      const classes = await readClassificationClasses(tenantKey);
      const totals = cobDate ? await readClassTotals(tenantKey, cobDate, { kind: 'LOAN', ...(officeIds ? { officeIds } : {}) }) : [];
      const currencies = [...new Set(totals.map((t) => t.currency))].sort();
      const rows: unknown[][] = [];
      for (const currency of currencies) {
        for (const c of classes) {
          const t = totals.find((x) => x.currency === currency && x.categoryId === c.categoryId);
          const zero = Money.zero(currency);
          const principal = t?.principalOutstanding ?? zero;
          const total = t?.totalOutstanding ?? zero;
          const pastDue = t?.pastDue ?? zero;
          const exposure = basis === 'TOTAL_OUTSTANDING' ? total : basis === 'PAST_DUE_ONLY' ? pastDue : principal;
          rows.push([
            c.categoryId,
            c.name,
            c.minDaysPastDue,
            c.maxDaysPastDue,
            currency,
            t?.accounts ?? 0,
            principal.toApiNumber(),
            total.toApiNumber(),
            pastDue.toApiNumber(),
            exposure.toApiNumber()
          ]);
        }
      }
      sendResultset(req, res, LOAN_CLASSIFICATION_COLUMNS, rows, {
        report: 'LoanClassification',
        source: 'classification-snapshot',
        exposureBasis: basis,
        ...(cobDate ? { cobDate } : {})
      });
    }
  }
];
