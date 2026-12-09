/**
 * The Fineract resources served under /fineract-provider/api/v1. Each slice that implements a resource
 * adds it here (engineering hand-off §5.1). Paths are Fineract's, as-is (`/authentication`,
 * `/businessdate`, `/clients`, ...); extensions follow api-design §3 and set `extension: true`.
 * Resources Fineract has that are out of scope (api-design §2) are simply absent: they get 404.
 */

import type { Router } from 'express';
import type { RouteSpec } from './access.js';
import { AUTHENTICATION_ROUTES, USERDETAILS_ROUTES } from './authentication.js';
import { TENANT_ROUTES } from './tenants.js';
import { BUSINESS_DATE_ROUTES } from './businessdate.js';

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
}

export const FINERACT_RESOURCES: readonly FineractResource[] = [
  { path: '/authentication', routes: AUTHENTICATION_ROUTES, scope: 'platform' },
  { path: '/userdetails', routes: USERDETAILS_ROUTES },
  { path: '/businessdate', routes: BUSINESS_DATE_ROUTES },
  { path: '/tenants', routes: TENANT_ROUTES, extension: true, scope: 'platform' }
];
