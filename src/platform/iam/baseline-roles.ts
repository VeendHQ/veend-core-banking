/**
 * Baseline roles seeded into every new tenant (FR-PLT-01 "default roles"; security-tenancy §2). Only the
 * roles whose permissions exist so far; each module slice adds its roles (OPS_OFFICER, FINANCE, TELLER,
 * ...) with its permissions. A tenant admin may change them afterwards: the seed never overwrites.
 */

import type { TxHandle } from '../tx/index.js';

const crud = (...entities: string[]) => entities.flatMap((e) => ['CREATE', 'UPDATE', 'DELETE'].map((a) => `${a}_${e}`));

export const BASELINE_ROLES: ReadonlyArray<{ name: string; description: string; permissions: readonly string[] }> = [
  {
    name: 'TENANT_ADMIN',
    description: 'Users, roles, products, charges and configuration; reads everything',
    permissions: [
      'ALL_FUNCTIONS_READ',
      ...crud('USER', 'ROLE', 'LOANPRODUCT', 'CHARGE', 'OFFICE', 'STAFF', 'PAYMENTTYPE', 'HOLIDAY', 'WEBHOOK'),
      // Organisation (P1): holidays, working days and enabled currencies.
      'ACTIVATE_HOLIDAY',
      'UPDATE_WORKINGDAYS',
      'UPDATE_CURRENCY',
      // Extensibility (P1): datatable definitions.
      ...crud('DATATABLE'),
      'REGISTER_DATATABLE',
      'DEREGISTER_DATATABLE',
      // Users and roles (P1): Fineract's role commands besides CRUD.
      'PERMISSIONS_ROLE',
      'ENABLE_ROLE',
      'DISABLE_ROLE',
      'UPDATE_CONFIGURATION',
      'UPDATE_MAKERCHECKER',
      // Fineract's PUT /permissions: which commands need a checker (maker-checker, P1).
      'UPDATE_PERMISSION',
      // Close of business (P4): retry a failed run, pause and resume COB.
      'EXECUTE_COB',
      'PAUSE_COB',
      // Fineract's POST /jobs/{jobId}?command=executeJob (P4).
      'EXECUTEJOB_SCHEDULER',
      // Delinquency ranges and buckets (P4, arrears).
      ...crud('DELINQUENCY_BUCKET', 'DELINQUENCY_RANGE')
    ]
  },
  { name: 'AUDITOR', description: 'Reads everything, including the audit log; changes nothing', permissions: ['ALL_FUNCTIONS_READ'] },
  {
    name: 'SERVICE_LENDING',
    description: 'Lending service client (veend-tenant): clients, loan products, charges and the loan lifecycle',
    permissions: [
      'ALL_FUNCTIONS_READ',
      'CREATE_CLIENT',
      'UPDATE_CLIENT',
      'DELETE_CLIENT',
      'CREATE_LOAN',
      'APPROVE_LOAN',
      'UNDOAPPROVAL_LOAN',
      'REJECT_LOAN',
      'DISBURSE_LOAN',
      // P3: loandata rows (compat L3 datatables, L10).
      'UPDATE_LOAN',
      'REPAYMENT_LOAN',
      'ADJUST_LOAN',
      // P2: veend-tenant keeps its products and charges in step with Fineract (compat P2-P6).
      'CREATE_LOANPRODUCT',
      'UPDATE_LOANPRODUCT',
      'CREATE_CHARGE',
      'UPDATE_CHARGE',
      'DELETE_CHARGE',
      // P2: veend-tenant's eligibility and offers (compat L2).
      'CALCULATE_LOANSCHEDULE'
    ]
  }
];

/** Tenant seeder: create missing baseline roles with their permissions; existing roles are left alone. */
export async function seedBaselineRoles(tx: TxHandle): Promise<void> {
  for (const role of BASELINE_ROLES) {
    const [created] = await tx.query<{ id: string }>(
      'INSERT INTO role (name, description) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING RETURNING id',
      [role.name, role.description]
    );
    if (!created) continue;
    const granted = await tx.execute(
      `INSERT INTO role_permission (role_id, permission_code)
       SELECT $1, code FROM permission WHERE code = ANY($2::text[])`,
      [created.id, role.permissions]
    );
    if (granted !== role.permissions.length) {
      throw new Error(`Baseline role ${role.name} names permissions the catalogue does not have`);
    }
  }
}
