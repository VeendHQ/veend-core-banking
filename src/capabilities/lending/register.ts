/**
 * Registers the lending commands (charges, loan products) with the application's command registry (once),
 * tells the chart of accounts which GL accounts loan products use (accounting BR-ACC-06), and gives the
 * posting engine loan products' role mappings (BR-ACC-04), and puts the LoanEngine in the account kernel's
 * engine registry (ADR-011).
 */

import { commandRegistry, type AnyCommandDefinition } from '../../platform/commands/define.js';
import { registerGlAccountUser, registerGlMappingSource } from '../../kernel/accounting/contract.js';
import { productEngines } from '../../kernel/account/contract.js';
import { loanEngine } from './engine/engine.js';
import { CHARGE_COMMANDS } from './charges/commands.js';
import { LOAN_PRODUCT_COMMANDS } from './products/commands.js';
import { LOAN_COMMANDS } from './loans/commands.js';
import { releaseIntegrityHold } from './loans/integrity.js';
import { LOAN_TRANSACTION_COMMANDS } from './loans/transactions.js';
import { LOAN_DATATABLE_COMMANDS } from './loans/datatables.js';
import { LOAN_COB } from './loans/cob.js';
import { DELINQUENCY_COMMANDS } from './delinquency/commands.js';
import { classifyLoan } from './delinquency/classify.js';
import { PROVISIONING_COMMANDS } from './provisioning/commands.js';

/**
 * A loan command closes its loan's lagging COB dates first (inline COB, FR-COB-05), and when it has run
 * reclassifies the loan's arrears as of the business date, as Fineract does after a transaction, so a
 * payment lifts a delinquency range at once rather than at the next COB.
 */
const forLoan = (command: AnyCommandDefinition): AnyCommandDefinition =>
  Object.freeze({
    ...command,
    cob: LOAN_COB,
    handle: async (ctx: Parameters<AnyCommandDefinition['handle']>[0]) => {
      const output = await command.handle(ctx);
      const loanId = (ctx.payload as { loanId?: unknown }).loanId;
      if (typeof loanId === 'number') await classifyLoan(ctx, loanId, ctx.businessDate);
      return output;
    }
  });

export const LENDING_COMMANDS = [
  ...CHARGE_COMMANDS,
  ...LOAN_PRODUCT_COMMANDS,
  ...DELINQUENCY_COMMANDS,
  ...PROVISIONING_COMMANDS,
  ...[...LOAN_COMMANDS, ...LOAN_TRANSACTION_COMMANDS, releaseIntegrityHold].map(forLoan),
  ...LOAN_DATATABLE_COMMANDS
];

for (const command of LENDING_COMMANDS) {
  if (!commandRegistry.has(command.type)) commandRegistry.register(command);
}

registerGlAccountUser({
  name: 'loan product',
  capability: 'lending',
  async uses(tx, glAccountId) {
    const [row] = await tx.query('SELECT 1 FROM loan_product_gl_mapping WHERE gl_account_id = $1 LIMIT 1', [glAccountId]);
    return Boolean(row);
  }
});

registerGlAccountUser({
  name: 'provisioning criteria',
  capability: 'lending',
  async uses(tx, glAccountId) {
    const [row] = await tx.query('SELECT 1 FROM provisioning_criteria_definition WHERE liability_account_id = $1 OR expense_account_id = $1 LIMIT 1', [glAccountId]);
    return Boolean(row);
  }
});

registerGlMappingSource({
  productType: 'LOAN',
  capability: 'lending',
  async mappings(tx, productId) {
    const rows = await tx.query<{ role: string; gl_account_id: string; payment_type_id: string | null; charge_id: string | null }>(
      'SELECT role, gl_account_id, payment_type_id, charge_id FROM loan_product_gl_mapping WHERE product_id = $1',
      [productId]
    );
    return rows.map((r) => ({
      role: r.role,
      glAccountId: Number(r.gl_account_id),
      ...(r.payment_type_id !== null ? { paymentTypeId: Number(r.payment_type_id) } : {}),
      ...(r.charge_id !== null ? { chargeId: Number(r.charge_id) } : {})
    }));
  }
});

if (!productEngines.has('LOAN')) productEngines.register(loanEngine);
