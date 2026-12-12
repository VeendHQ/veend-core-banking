/**
 * Lending's exposure source for the classification engine (ADR-011; kernel `registerExposureSource`):
 * one active loan's days past due and outstanding amounts as of a date, read under lending's role.
 *
 * - Days past due as of date D are D less the oldest overdue instalment's due date (`overdue_since` from the
 *   loan's latest arrears classification), at least 0: Fineract's provisioning age. COB for D classifies the
 *   arrears as of D + 1 (an instalment due on D is overdue the next morning), so the same loan is 0 days past
 *   due at D and 1 day in arrears in that morning's reports.
 * - Outstanding amounts are the loan summary's sums over its instalments; past due is the overdue amount of
 *   that classification, all components.
 * - Only an active (300), disbursed loan carries an exposure; written-off, closed and overpaid loans none.
 */

import type { Exposure, ExposureProduct } from '../../../kernel/account/contract.js';
import { Money } from '../../../platform/money/index.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { LOAN_STATUS } from '../engine/status.js';

const EXPOSURE = `
  SELECT a.product_id, c.office_id, a.currency_code, l.npa,
         CASE WHEN d.overdue_since IS NOT NULL AND d.overdue_since < $2::date THEN $2::date - d.overdue_since ELSE 0 END AS dpd,
         s.principal::text AS principal, s.total::text AS total,
         (coalesce(d.overdue_principal, 0) + coalesce(d.overdue_interest, 0) + coalesce(d.overdue_fee, 0) + coalesce(d.overdue_penalty, 0))::text AS past_due
    FROM loan l
    JOIN financial_account a ON a.id_space = 'LOAN' AND a.id = l.id
    JOIN client c ON c.id = a.client_id
    JOIN LATERAL (
      SELECT sum(i.principal_due - i.principal_paid - i.principal_written_off) AS principal,
             sum(i.principal_due - i.principal_paid - i.principal_written_off
                 + i.interest_due - i.interest_paid - i.interest_waived - i.interest_written_off
                 + i.fee_due - i.fee_paid - i.fee_waived - i.fee_written_off
                 + i.penalty_due - i.penalty_paid - i.penalty_waived - i.penalty_written_off) AS total
        FROM loan_installment i WHERE i.loan_id = l.id
    ) s ON true
    LEFT JOIN loan_delinquency d ON d.loan_id = l.id
   WHERE l.id = $1 AND a.status = ${LOAN_STATUS.ACTIVE} AND l.disbursed_on IS NOT NULL`;

export async function loanExposure(tx: TxHandle, loanId: number, asOf: string): Promise<Exposure | undefined> {
  const [row] = await tx.query<{ product_id: string; office_id: string; currency_code: string; npa: boolean; dpd: number; principal: string; total: string; past_due: string }>(
    EXPOSURE,
    [loanId, asOf]
  );
  if (!row) return undefined;
  const currency = row.currency_code;
  return {
    kind: 'LOAN',
    accountId: loanId,
    productId: Number(row.product_id),
    officeId: Number(row.office_id),
    currency,
    daysPastDue: row.dpd,
    principalOutstanding: Money.fromDb(row.principal, currency),
    totalOutstanding: Money.fromDb(row.total, currency),
    pastDue: Money.fromDb(row.past_due, currency),
    npa: row.npa
  };
}

export async function loanExposureProducts(tx: TxHandle): Promise<ExposureProduct[]> {
  const rows = await tx.query<{ id: string; name: string }>('SELECT id, name FROM loan_product ORDER BY id');
  return rows.map((r) => ({ id: Number(r.id), name: r.name }));
}
