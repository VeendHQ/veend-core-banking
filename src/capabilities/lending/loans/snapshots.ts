/**
 * The COB report snapshot and the two loan reports veend-tenant reads (05-modules/cob-jobs.md FR-COB-04;
 * reporting.md FR-RPT-03/04, BR-RPT-01..03; compat R1-R3).
 *
 * - REPORT_SNAPSHOTS (a lending tenant step, after a run succeeds): one `rpt_loan_snapshot` row per active
 *   loan for the COB date, replacing any rows a rerun left. Snapshots older than SNAPSHOT_RETENTION_DAYS
 *   are pruned, except month-ends.
 * - `Aging Detail` and `ActiveLoansSummary` read the latest snapshot. Before the first COB run there is
 *   none, so they compute the same figures from the loans as they stand (`source: 'live'`).
 *
 * Both reproduce Fineract's stock report SQL (1.9 `0002_initial_data.xml`, "Aging Detail" and "Active
 * Loans - Summary"), whose column positions match every index veend-tenant reads (D2.2 §3):
 * - office: the client's office, indented with ".." per level below the head office; the filter
 *   `R_officeId` takes that office and the offices under it (BR-RPT-03);
 * - currency: the currency's display symbol, else its code;
 * - status 300 loans only; the "Aging Detail" rows are those in arrears, by office, currency, account no;
 * - amounts are strings at the database scale, as Fineract's result sets give them (BR-RPT-01); an
 *   overdue column that no loan in the group contributes to is null, as SQL's SUM over no arrears rows;
 * - the weeks and days bands are the stock SQL's labels, including its odd spacing (`' 1'`, `'2'`),
 *   because veend-tenant compares them as strings (reporting.md §12).
 *
 * [A] ActiveLoansSummary is LendLot's own report (not stock); production's SQL is still to be extracted
 * (D2.2). The stock "Active Loans - Summary" is used until then.
 * [A] The loan officer, fund and purpose filters: loans have none yet, so any value but -1 matches no loan,
 * as Fineract's `ifnull(x, -10) = value` would.
 */

import type { CobTenantContext } from '../../../platform/cob/index.js';
import type { BindValue, TxHandle } from '../../../platform/tx/index.js';
import { LOAN_STATUS } from '../engine/status.js';
import { LOAN_TRANSACTION_TYPE } from './store.js';

/** Daily snapshots kept; month-end snapshots are kept regardless. */
export const SNAPSHOT_RETENTION_DAYS = 31;

const AMOUNTS = [
  'loan_amount',
  'principal_disbursed',
  'principal_repaid',
  'principal_outstanding',
  'principal_overdue',
  'interest_charged',
  'interest_repaid',
  'interest_outstanding',
  'interest_overdue',
  'fee_charged',
  'fee_repaid',
  'fee_outstanding',
  'fee_overdue',
  'penalty_charged',
  'penalty_repaid',
  'penalty_outstanding',
  'penalty_overdue'
] as const;

const SNAPSHOT_COLUMNS = [
  'loan_id',
  'loan_account_no',
  'product_id',
  'currency_code',
  'office_id',
  'office_hierarchy',
  'office_name',
  'client_id',
  'client_account_no',
  'client_name',
  ...AMOUNTS,
  'days_in_arrears',
  'overdue_since',
  'delinquency_range_id',
  'npa'
] as const;

/**
 * Each active loan's figures as of business date `$1` (the day after the COB date for a snapshot): the
 * loan summary's sums over its instalments (fees include those collected at disbursement, as in GET
 * /loans), and the overdue amounts and date from its latest arrears classification.
 */
const POSITIONS = `
  SELECT l.id AS loan_id, a.account_no AS loan_account_no, a.product_id, a.currency_code,
         o.id AS office_id, o.hierarchy AS office_hierarchy, o.name AS office_name,
         c.id AS client_id, c.account_no AS client_account_no, c.display_name AS client_name,
         l.disbursed_principal AS loan_amount,
         l.disbursed_principal AS principal_disbursed,
         s.principal_repaid,
         s.principal_outstanding,
         coalesce(d.overdue_principal, 0) AS principal_overdue,
         s.interest_charged,
         s.interest_repaid,
         s.interest_outstanding,
         coalesce(d.overdue_interest, 0) AS interest_overdue,
         s.fee_charged + coalesce(f.fees, 0) AS fee_charged,
         s.fee_repaid + coalesce(f.fees, 0) AS fee_repaid,
         s.fee_outstanding,
         coalesce(d.overdue_fee, 0) AS fee_overdue,
         s.penalty_charged,
         s.penalty_repaid,
         s.penalty_outstanding,
         coalesce(d.overdue_penalty, 0) AS penalty_overdue,
         CASE WHEN d.overdue_since < $1::date THEN $1::date - d.overdue_since ELSE 0 END AS days_in_arrears,
         CASE WHEN d.overdue_since < $1::date THEN d.overdue_since END AS overdue_since,
         d.range_id AS delinquency_range_id,
         l.npa
    FROM loan l
    JOIN financial_account a ON a.id_space = 'LOAN' AND a.id = l.id
    JOIN client c ON c.id = a.client_id
    JOIN office o ON o.id = c.office_id
    JOIN LATERAL (
      SELECT sum(i.principal_paid) AS principal_repaid,
             sum(i.principal_due - i.principal_paid - i.principal_written_off) AS principal_outstanding,
             sum(i.interest_due) AS interest_charged,
             sum(i.interest_paid) AS interest_repaid,
             sum(i.interest_due - i.interest_paid - i.interest_waived - i.interest_written_off) AS interest_outstanding,
             sum(i.fee_due) AS fee_charged,
             sum(i.fee_paid) AS fee_repaid,
             sum(i.fee_due - i.fee_paid - i.fee_waived - i.fee_written_off) AS fee_outstanding,
             sum(i.penalty_due) AS penalty_charged,
             sum(i.penalty_paid) AS penalty_repaid,
             sum(i.penalty_due - i.penalty_paid - i.penalty_waived - i.penalty_written_off) AS penalty_outstanding
        FROM loan_installment i WHERE i.loan_id = l.id
    ) s ON true
    LEFT JOIN LATERAL (
      SELECT sum(t.amount) AS fees FROM loan_transaction t
       WHERE t.loan_id = l.id AND t.type = ${LOAN_TRANSACTION_TYPE.REPAYMENT_AT_DISBURSEMENT} AND NOT t.reversed
    ) f ON true
    LEFT JOIN loan_delinquency d ON d.loan_id = l.id
   WHERE a.status = ${LOAN_STATUS.ACTIVE} AND l.disbursed_on IS NOT NULL`;

/** The same positions for provisioning's live runs (business date `$1`), whose rows it groups. */
export const LOAN_POSITIONS_SQL = POSITIONS;

/** REPORT_SNAPSHOTS (FR-COB-04): snapshot the active loans as of the COB date, then prune old snapshots. */
export async function snapshotLoans(ctx: CobTenantContext): Promise<void> {
  const { tx, cobDate } = ctx;
  await tx.execute('DELETE FROM rpt_loan_snapshot WHERE cob_date = $1', [cobDate]);
  const columns = SNAPSHOT_COLUMNS.join(', ');
  const written = await tx.execute(
    `INSERT INTO rpt_loan_snapshot (cob_date, ${columns})
     SELECT $2::date, ${columns} FROM (${POSITIONS}) p`,
    [addDay(cobDate), cobDate]
  );
  const pruned = await tx.execute(
    `DELETE FROM rpt_loan_snapshot
      WHERE cob_date < $1::date - $2::int
        AND cob_date <> (date_trunc('month', cob_date) + interval '1 month - 1 day')::date`,
    [cobDate, SNAPSHOT_RETENTION_DAYS]
  );
  ctx.stats.reportSnapshot = { loans: written, pruned };
}

function addDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Where a report's figures came from (FR-RPT-08). */
export interface ReportSource {
  source: 'snapshot' | 'live';
  /** The business date the figures are as of: the day after the snapshot's COB date, or today's. */
  asOf: string;
  /** The snapshot's COB date. */
  cobDate?: string;
}

/** The latest snapshot's rows as `p`, else the live positions as of the business date. */
async function positionsSource(tx: TxHandle, businessDate: string): Promise<{ from: string; params: BindValue[]; meta: ReportSource }> {
  const [latest] = await tx.query<{ cob_date: string | null }>("SELECT to_char(max(cob_date), 'YYYY-MM-DD') AS cob_date FROM rpt_loan_snapshot");
  const cobDate = latest?.cob_date ?? undefined;
  if (cobDate) {
    return {
      from: '(SELECT * FROM rpt_loan_snapshot WHERE cob_date = $1::date) p',
      params: [cobDate],
      meta: { source: 'snapshot', asOf: addDay(cobDate), cobDate }
    };
  }
  return { from: `(${POSITIONS}) p`, params: [businessDate], meta: { source: 'live', asOf: businessDate } };
}

/** The office's hierarchy, or undefined when there is no such office. */
async function hierarchyOf(tx: TxHandle, officeId: number): Promise<string | undefined> {
  const [row] = await tx.query<{ hierarchy: string }>('SELECT hierarchy FROM office WHERE id = $1', [officeId]);
  return row?.hierarchy;
}

/** "Office/Branch": the name indented with ".." per level below the head office. */
export function officeLabel(hierarchy: string, name: string): string {
  return '..'.repeat(Math.max(0, hierarchy.split('.').length - 2)) + name;
}

/** The stock report's "Weeks In Arrears Band" (its labels and spacing as they are). */
export function weeksInArrearsBand(days: number): string {
  const bands: Array<[number, string]> = [
    [7, '<1'],
    [8, ' 1'],
    [15, '2'],
    [22, ' 3'],
    [29, ' 4'],
    [36, ' 5'],
    [43, ' 6'],
    [50, ' 7'],
    [57, ' 8'],
    [64, ' 9'],
    [71, '10'],
    [78, '11'],
    [85, '12']
  ];
  return bands.find(([below]) => days < below)?.[1] ?? '12+';
}

/** The stock report's "Days in Arrears Band". */
export function daysInArrearsBand(days: number): string {
  if (days < 31) return '0 - 30';
  if (days < 61) return '30 - 60';
  if (days < 91) return '60 - 90';
  if (days < 181) return '90 - 180';
  if (days < 361) return '180 - 360';
  return '> 360';
}

export const AGING_DETAIL_COLUMNS = [
  'Office/Branch',
  'Currency',
  'Client Account No.',
  'Client Name',
  'Account Number',
  'Loan Amount',
  'Original Principal',
  'Original Interest',
  'Principal Paid',
  'Interest Paid',
  'Principal Overdue',
  'Interest Overdue',
  'Days in Arrears',
  'Weeks In Arrears Band',
  'Days in Arrears Band'
] as const;

export interface ReportResult {
  rows: Array<Array<string | null>>;
  meta: ReportSource;
}

/** `Aging Detail` (compat R3): the office's (and its sub-offices') active loans in arrears. */
export async function agingDetail(tx: TxHandle, params: { officeId: number; businessDate: string }): Promise<ReportResult> {
  const { from, params: bind, meta } = await positionsSource(tx, params.businessDate);
  const hierarchy = await hierarchyOf(tx, params.officeId);
  if (hierarchy === undefined) return { rows: [], meta };
  const rows = await tx.query<Record<string, string | number>>(
    `SELECT p.office_hierarchy, p.office_name, coalesce(cur.display_symbol, p.currency_code) AS currency,
            p.client_account_no, p.client_name, p.loan_account_no,
            p.loan_amount::text, p.principal_disbursed::text, p.interest_charged::text, p.principal_repaid::text,
            p.interest_repaid::text, p.principal_overdue::text, p.interest_overdue::text, p.days_in_arrears
       FROM ${from}
       LEFT JOIN currency cur ON cur.code = p.currency_code
      WHERE p.days_in_arrears > 0 AND p.office_hierarchy LIKE $${bind.length + 1} || '%'
      ORDER BY p.office_hierarchy, coalesce(cur.display_symbol, p.currency_code), p.loan_account_no`,
    [...bind, hierarchy]
  );
  return {
    meta,
    rows: rows.map((r) => {
      const days = Number(r.days_in_arrears);
      return [
        officeLabel(String(r.office_hierarchy), String(r.office_name)),
        String(r.currency),
        String(r.client_account_no),
        String(r.client_name),
        String(r.loan_account_no),
        String(r.loan_amount),
        String(r.principal_disbursed),
        String(r.interest_charged),
        String(r.principal_repaid),
        String(r.interest_repaid),
        String(r.principal_overdue),
        String(r.interest_overdue),
        String(days),
        weeksInArrearsBand(days),
        daysInArrearsBand(days)
      ];
    })
  };
}

export const ACTIVE_LOANS_SUMMARY_COLUMNS = [
  'Office/Branch',
  'Currency',
  'No. of Clients',
  'No. Active Loans',
  'No. of Loans in Arrears',
  'Total Loans Disbursed',
  'Principal Repaid',
  'Principal Outstanding',
  'Principal Overdue',
  'Total Interest',
  'Interest Repaid',
  'Interest Outstanding',
  'Interest Overdue',
  'Total Fees',
  'Fees Repaid',
  'Fees Outstanding',
  'Fees Overdue',
  'Total Penalties',
  'Penalties Repaid',
  'Penalties Outstanding',
  'Penalties Overdue',
  'Portfolio at Risk %'
] as const;

export interface ActiveLoansSummaryParams {
  officeId: number;
  businessDate: string;
  /** A currency code, or '-1' for all. */
  currency: string;
  /** A product id, or -1 for all. */
  productId: number;
  /** -1 for all; loans carry no officer, fund or purpose yet, so any other value matches none. */
  loanOfficerId: number;
  fundId: number;
  loanPurposeId: number;
  /** 1: principal; 2: + interest; 3: + fees; 4: + penalties (with the stock report's denominator). */
  parType: number;
}

/** The stock report's "Portfolio at Risk %" expression over the grouped sums `x`. */
function parExpression(parType: number): string {
  const ratio = (overdue: string, outstanding: string) => `round((${overdue}) * 100 / nullif(${outstanding}, 0), 2)::text`;
  switch (parType) {
    case 1:
      return ratio('x.principal_overdue', 'x.principal_outstanding');
    case 2:
      return ratio('x.principal_overdue + x.interest_overdue', 'x.principal_outstanding + x.interest_outstanding');
    case 3:
      return ratio('x.principal_overdue + x.interest_overdue + x.fees_overdue', 'x.principal_outstanding + x.interest_outstanding + x.fees_outstanding');
    case 4:
      // The stock SQL adds penalties *overdue* (not outstanding) to the denominator; kept as it is.
      return ratio(
        'x.principal_overdue + x.interest_overdue + x.fees_overdue + x.penalties_overdue',
        'x.principal_outstanding + x.interest_outstanding + x.fees_outstanding + x.penalties_overdue'
      );
    default:
      return `'invalid PAR Type'`;
  }
}

/** `ActiveLoansSummary` (compat R1/R2): per office under `officeId` and currency, the active loans' totals. */
export async function activeLoansSummary(tx: TxHandle, params: ActiveLoansSummaryParams): Promise<ReportResult> {
  const { from, params: bind, meta } = await positionsSource(tx, params.businessDate);
  const hierarchy = await hierarchyOf(tx, params.officeId);
  const unattributed = params.loanOfficerId !== -1 || params.fundId !== -1 || params.loanPurposeId !== -1;
  if (hierarchy === undefined || unattributed) return { rows: [], meta };
  const at = (n: number) => `$${bind.length + n}`;
  const overdue = (column: string) => `sum(CASE WHEN p.days_in_arrears > 0 THEN p.${column} END)`;
  const rows = await tx.query<Record<string, string | null>>(
    `SELECT x.office_hierarchy, x.office_name, x.currency,
            x.client_count::text, x.active_loan_count::text, x.loans_in_arrears_count::text,
            x.principal::text, x.principal_repaid::text, x.principal_outstanding::text, x.principal_overdue::text,
            x.interest::text, x.interest_repaid::text, x.interest_outstanding::text, x.interest_overdue::text,
            x.fees::text, x.fees_repaid::text, x.fees_outstanding::text, x.fees_overdue::text,
            x.penalties::text, x.penalties_repaid::text, x.penalties_outstanding::text, x.penalties_overdue::text,
            ${parExpression(params.parType)} AS par
       FROM (
         SELECT p.office_id, p.office_hierarchy, p.office_name, coalesce(cur.display_symbol, p.currency_code) AS currency,
                count(DISTINCT p.client_id) AS client_count,
                count(DISTINCT p.loan_id) AS active_loan_count,
                count(DISTINCT p.loan_id) FILTER (WHERE p.days_in_arrears > 0) AS loans_in_arrears_count,
                sum(p.principal_disbursed) AS principal, sum(p.principal_repaid) AS principal_repaid,
                sum(p.principal_outstanding) AS principal_outstanding, ${overdue('principal_overdue')} AS principal_overdue,
                sum(p.interest_charged) AS interest, sum(p.interest_repaid) AS interest_repaid,
                sum(p.interest_outstanding) AS interest_outstanding, ${overdue('interest_overdue')} AS interest_overdue,
                sum(p.fee_charged) AS fees, sum(p.fee_repaid) AS fees_repaid,
                sum(p.fee_outstanding) AS fees_outstanding, ${overdue('fee_overdue')} AS fees_overdue,
                sum(p.penalty_charged) AS penalties, sum(p.penalty_repaid) AS penalties_repaid,
                sum(p.penalty_outstanding) AS penalties_outstanding, ${overdue('penalty_overdue')} AS penalties_overdue
           FROM ${from}
           LEFT JOIN currency cur ON cur.code = p.currency_code
          WHERE p.office_hierarchy LIKE ${at(1)} || '%'
            AND (${at(2)}::text = '-1' OR p.currency_code = ${at(2)}::text)
            AND (${at(3)}::bigint = -1 OR p.product_id = ${at(3)}::bigint)
          GROUP BY p.office_id, p.office_hierarchy, p.office_name, coalesce(cur.display_symbol, p.currency_code), p.currency_code
       ) x
      ORDER BY x.office_hierarchy, x.currency`,
    [...bind, hierarchy, params.currency, params.productId]
  );
  return {
    meta,
    rows: rows.map((r) => [
      officeLabel(String(r.office_hierarchy), String(r.office_name)),
      r.currency,
      r.client_count,
      r.active_loan_count,
      r.loans_in_arrears_count,
      r.principal,
      r.principal_repaid,
      r.principal_outstanding,
      r.principal_overdue,
      r.interest,
      r.interest_repaid,
      r.interest_outstanding,
      r.interest_overdue,
      r.fees,
      r.fees_repaid,
      r.fees_outstanding,
      r.fees_overdue,
      r.penalties,
      r.penalties_repaid,
      r.penalties_outstanding,
      r.penalties_overdue,
      r.par
    ])
  };
}
