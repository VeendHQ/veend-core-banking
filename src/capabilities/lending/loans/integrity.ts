/**
 * Loan integrity (05-modules/cob-jobs.md BR-COB-07): the INVARIANTS step (slot 90) of lending's close of
 * business, the hold it places, and the command that releases it.
 *
 * - The check (`engine/integrity.ts`): the account's balances against the instalments, and the loan's
 *   journal lines against its balances. Only loans that were disbursed are checked; before disbursement
 *   the instalments are a projection and the account owes nothing.
 * - A loan whose records disagree is put on hold (`loan.integrity_hold`), with what disagreed, and event
 *   `loan.integrity_hold_placed` is raised for operations (a P1 alert). A held loan takes no commands but
 *   reads (`lockLoan`: 403 `error.msg.loan.integrity.hold`), and close of business skips it (the LOAN
 *   target's `held`). The run's report lists the held loans (`stats.integrityHolds`).
 * - Releasing [Extension]: `POST /loans/{id}?command=releaseintegrityhold` (RELEASEINTEGRITYHOLD_LOAN),
 *   always with a checker. It checks again first and is refused while the records still disagree (403
 *   `error.msg.loan.integrity.issues.remain`): the hold is lifted once the records were repaired. Event
 *   `loan.integrity_hold_released`.
 */

import { z } from 'zod';
import { loanRoleBalances } from '../../../kernel/accounting/contract.js';
import type { CobItemContext, CobTenantContext } from '../../../platform/cob/index.js';
import { defineCommand } from '../../../platform/commands/define.js';
import { DomainRuleError } from '../../../platform/commands/errors.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { integrityIssues, type IntegrityIssue } from '../engine/integrity.js';
import { LOAN_STATUS } from '../engine/status.js';
import { entityId } from '../shared.js';
import { loanEvent, loanResult } from './commands.js';
import { getLoan, loanInstallments, type Loan } from './store.js';

const CHECKED_STATUSES: ReadonlySet<number> = new Set([LOAN_STATUS.ACTIVE, LOAN_STATUS.OVERPAID, LOAN_STATUS.WRITTEN_OFF, LOAN_STATUS.CLOSED]);

/** What disagrees on the loan now; empty when its records agree or it was never disbursed. */
export async function loanIntegrityIssues(tx: TxHandle, loan: Loan): Promise<IntegrityIssue[]> {
  if (!loan.disbursedOn || !CHECKED_STATUSES.has(loan.account.status)) return [];
  const currency = loan.account.currency;
  return integrityIssues({
    accountingRule: loan.account.terms.accountingRule,
    currency,
    balances: loan.balances,
    installments: await loanInstallments(tx, loan.id, currency),
    ledger: await loanRoleBalances(tx, loan.id, currency)
  });
}

/** For the LOAN target: is the loan held out of close of business? */
export async function loanOnIntegrityHold(tx: TxHandle, loanId: number): Promise<boolean> {
  const [row] = await tx.query<{ held: boolean }>('SELECT integrity_hold AS held FROM loan WHERE id = $1', [loanId]);
  return row?.held === true;
}

/** Step INVARIANTS (slot 90). */
export async function checkLoanIntegrity(ctx: CobItemContext): Promise<void> {
  const { tx, itemId, cobDate } = ctx;
  const loan = await getLoan(tx, itemId, { lock: true });
  const issues = await loanIntegrityIssues(tx, loan);
  if (issues.length === 0) return;
  await tx.execute('UPDATE loan SET integrity_hold = true, integrity_hold_on = $2, integrity_issues = $3::jsonb, updated_at = now() WHERE id = $1', [
    loan.id,
    cobDate,
    JSON.stringify(issues)
  ]);
  ctx.emit({
    type: 'loan.integrity_hold_placed',
    aggregate: { type: 'loan', id: loan.id },
    data: { loanId: loan.id, cobDate, severity: 'P1', issues }
  });
}

/** Tenant step: the run's report lists the loans on hold (cob-jobs §12). */
export async function reportIntegrityHolds(ctx: CobTenantContext): Promise<void> {
  const rows = await ctx.tx.query<{ id: string }>('SELECT id FROM loan WHERE integrity_hold ORDER BY id LIMIT 1000');
  ctx.stats.integrityHolds = rows.map((r) => Number(r.id));
}

const releaseSchema = z.object({ loanId: entityId, note: z.string().max(1000).nullish() }).strict();

export const releaseIntegrityHold = defineCommand({
  type: 'RELEASEINTEGRITYHOLD_LOAN',
  permission: 'RELEASEINTEGRITYHOLD_LOAN',
  resource: 'loan',
  capability: 'lending',
  schema: releaseSchema,
  idempotency: 'optional',
  requiresChecker: () => Promise.resolve(true),
  async handle(ctx) {
    const { tx, payload: p, audit } = ctx;
    const loan = await getLoan(tx, p.loanId, { lock: true });
    if (!loan.integrityHold) {
      throw new DomainRuleError('error.msg.loan.integrity.not.held', `Loan ${loan.id} is not on integrity hold.`, loan.id); // [Extension]
    }
    const issues = await loanIntegrityIssues(tx, loan);
    if (issues.length > 0) {
      throw new DomainRuleError(
        'error.msg.loan.integrity.issues.remain', // [Extension]
        `Loan ${loan.id}'s records still disagree (${issues.map((i) => i.check).join(', ')}); repair them before releasing the hold.`,
        loan.id,
        issues
      );
    }
    await tx.execute('UPDATE loan SET integrity_hold = false, integrity_hold_on = NULL, integrity_issues = NULL, updated_at = now() WHERE id = $1', [loan.id]);
    audit({ entity: 'loan', entityId: loan.id, before: { integrityHold: loan.integrityHold }, after: { integrityHold: null } });
    loanEvent(ctx, 'loan.integrity_hold_released', loan, { heldOn: loan.integrityHold.on, ...(p.note ? { note: p.note } : {}) });
    return { result: loanResult(loan, { integrityHold: false, ...(p.note ? { note: p.note } : {}) }), entity: 'loan', entityId: loan.id };
  }
});
