/**
 * The Fineract resources served under /fineract-provider/api/v1. Each slice that implements a resource
 * adds it here (engineering hand-off §5.1). Paths are Fineract's, as-is (`/authentication`,
 * `/businessdate`, `/clients`, ...); extensions follow api-design §3 and set `extension: true`.
 * Resources Fineract has that are out of scope (api-design §2) are simply absent: they get 404.
 */

import type { Router } from 'express';
import type { Capability } from '../../platform/tenancy/capabilities.js';
import type { DeploymentProfile } from '../../config/profiles.js';
import type { RouteSpec } from './access.js';
import { AUTHENTICATION_ROUTES, USERDETAILS_ROUTES } from './authentication.js';
import { TENANT_ROUTES } from './tenants.js';
import { BATCH_ROUTES } from './batches.js';
import { BUSINESS_DATE_ROUTES } from './businessdate.js';
import { COB_RUN_ROUTES } from './cobruns.js';
import { CONFIGURATION_ROUTES } from './configurations.js';
import { PERMISSION_ROUTES } from './permissions.js';
import { MAKERCHECKER_ROUTES } from './makercheckers.js';
import { ROLE_ROUTES } from './roles.js';
import { USER_ROUTES } from './users.js';
import { AUDIT_ROUTES } from './audits.js';
import {
  CURRENCY_ROUTES,
  HOLIDAY_ROUTES,
  OFFICE_ROUTES,
  PAYMENT_TYPE_ROUTES,
  STAFF_ROUTES,
  WORKING_DAYS_ROUTES
} from './organisation.js';
import { CLIENT_ROUTES, SEARCH_ROUTES } from './clients.js';
import { DATATABLE_ROUTES } from './datatables.js';
import { CHARGE_ROUTES } from './charges.js';
import { DELINQUENCY_ROUTES } from './delinquency.js';
import { PROVISIONING_CATEGORY_ROUTES, PROVISIONING_CRITERIA_ROUTES, PROVISIONING_ENTRY_ROUTES } from './provisioning.js';
import { LOAN_PRODUCT_ROUTES } from './loanproducts.js';
import { LOAN_ROUTES } from './loans.js';
import { GL_ACCOUNT_ROUTES } from './glaccounts.js';
import { GL_CLOSURE_ROUTES } from './glclosures.js';
import { JOURNAL_ENTRY_ROUTES } from './journalentries.js';
import { JOB_ROUTES } from './jobs.js';
import { LOAN_REPORT_ROUTES } from './loan-reports.js';
import { RUNREPORT_ROUTES } from './runreports.js';
import { RISK_REPORT_ROUTES } from './risk-reports.js';

export interface FineractResource {
  /** Path under /api/v1, starting with a slash, for example `/businessdate`. */
  path: string;
  /**
   * The resource's routes, each with its access rule (access.ts). Production resources must use this:
   * the route-table test checks every one for 401 and 403.
   */
  routes?: readonly RouteSpec[];
  /** A ready-made router, for test fixtures only. */
  router?: Router;
  /** True for a Fineract-Mod extension (marked `x-fineract-mod-extension` in the OpenAPI document). */
  extension?: boolean;
  /**
   * `tenant` (default): the caller's tenant is resolved and checked before the routes run
   * (tenant-resolver.ts), and `req.tenant` is set. `platform`: resources that do not belong to one
   * tenant (sign-in, tenant administration); their access rules do all the checking.
   */
  scope?: 'tenant' | 'platform';
  /**
   * The capability that owns the resource (ADR-011), e.g. `lending` for `/loans`. Mounted only when the
   * deployment profile enables it (S12, src/config/profiles.ts); a disabled capability's paths get 404,
   * as resources Fineract-Mod does not serve. Platform resources leave it out and are always mounted.
   */
  capability?: Capability;
}

export const FINERACT_RESOURCES: readonly FineractResource[] = [
  { path: '/authentication', routes: AUTHENTICATION_ROUTES, scope: 'platform' },
  { path: '/userdetails', routes: USERDETAILS_ROUTES },
  { path: '/businessdate', routes: BUSINESS_DATE_ROUTES },
  { path: '/configurations', routes: CONFIGURATION_ROUTES },
  { path: '/permissions', routes: PERMISSION_ROUTES },
  { path: '/makercheckers', routes: MAKERCHECKER_ROUTES },
  // Close of business (P4): the runs the clock starts, their progress, pause/resume and retry.
  { path: '/cobruns', routes: COB_RUN_ROUTES, extension: true },
  // Fineract's scheduler jobs (P4): Loan COB with its run history, and a manual run.
  { path: '/jobs', routes: JOB_ROUTES },
  // Several requests in one call, optionally in one transaction (P3, composite booking FR-LN-07).
  { path: '/batches', routes: BATCH_ROUTES },
  // Users, roles and the audit trail (P1).
  { path: '/users', routes: USER_ROUTES },
  { path: '/roles', routes: ROLE_ROUTES },
  { path: '/audits', routes: AUDIT_ROUTES },
  // Organisation (P1): financial kernel reference data, served by every profile.
  { path: '/offices', routes: OFFICE_ROUTES, capability: 'kernel' },
  { path: '/staff', routes: STAFF_ROUTES, capability: 'kernel' },
  { path: '/currencies', routes: CURRENCY_ROUTES, capability: 'kernel' },
  { path: '/paymenttypes', routes: PAYMENT_TYPE_ROUTES, capability: 'kernel' },
  { path: '/holidays', routes: HOLIDAY_ROUTES, capability: 'kernel' },
  { path: '/workingdays', routes: WORKING_DAYS_ROUTES, capability: 'kernel' },
  // Clients (P1): the party record, and Fineract's search over it (C1-C4).
  { path: '/clients', routes: CLIENT_ROUTES, capability: 'kernel' },
  { path: '/search', routes: SEARCH_ROUTES, capability: 'kernel' },
  // Extensibility (P1): datatables as typed attributes, no runtime DDL.
  { path: '/datatables', routes: DATATABLE_ROUTES, capability: 'kernel' },
  // Accounting (P3): the chart of accounts, financial kernel, served by every profile.
  { path: '/glaccounts', routes: GL_ACCOUNT_ROUTES, capability: 'kernel' },
  { path: '/glclosures', routes: GL_CLOSURE_ROUTES, capability: 'kernel' },
  { path: '/journalentries', routes: JOURNAL_ENTRY_ROUTES, capability: 'kernel' },
  // Reports through Fineract's /runreports mechanism: the trial balance (FR-ACC-07).
  { path: '/runreports', routes: RUNREPORT_ROUTES, capability: 'kernel' },
  // Lending (P2): charges, loan products and the loan template; lender and bank profiles.
  { path: '/charges', routes: CHARGE_ROUTES, capability: 'lending' },
  { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES, capability: 'lending' },
  { path: '/delinquency', routes: DELINQUENCY_ROUTES, capability: 'lending' },
  // Loan-loss provisioning (P4, FR-WO-05/06): categories, criteria and runs; Credit risk's (ADR-011).
  { path: '/provisioningcategory', routes: PROVISIONING_CATEGORY_ROUTES, capability: 'risk' },
  { path: '/provisioningcriteria', routes: PROVISIONING_CRITERIA_ROUTES, capability: 'risk' },
  { path: '/provisioningentries', routes: PROVISIONING_ENTRY_ROUTES, capability: 'risk' },
  { path: '/loans', routes: LOAN_ROUTES, capability: 'lending' },
  // The loan reports veend-tenant reads (R1-R3), served from the COB snapshot (P4, FR-COB-04).
  { path: '/runreports', routes: LOAN_REPORT_ROUTES, capability: 'lending' },
  // Credit risk's classification report (ADR-011): PAR-by-class and CBN 761's buckets from one snapshot.
  { path: '/runreports', routes: RISK_REPORT_ROUTES, capability: 'risk' },
  { path: '/tenants', routes: TENANT_ROUTES, extension: true, scope: 'platform' }
];

/** The resources a profile serves: platform resources, plus those of the capabilities it enables. */
export function resourcesFor(profile: DeploymentProfile, resources: readonly FineractResource[] = FINERACT_RESOURCES): FineractResource[] {
  return resources.filter((r) => r.capability === undefined || profile.capabilities.includes(r.capability));
}
