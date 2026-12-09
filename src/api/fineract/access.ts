/**
 * Route access rules (FR-PLT-04, security-tenancy §2). Every Fineract route declares one, and the
 * router is built from those declarations, so no route exists without a rule; the route-table test
 * (test/platform/iam/route-table.test.ts) checks 401 and 403 on each.
 *
 *   'public'          no caller needed (POST /authentication)
 *   'authenticated'   any caller (GET /userdetails)
 *   'platformAdmin'   a platform client with the PLATFORM_ADMIN scope (/tenants)
 *   { permission }    a tenant caller holding the code (ALL_FUNCTIONS and ALL_FUNCTIONS_READ apply)
 *
 * Commands also check their permission in the command bus (S8); this is the route-level gate.
 */

import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import { hasPermission } from '../../platform/iam/permissions.js';
import { isPlatformAdmin } from '../../platform/iam/principal.js';
import { unAuthenticated, unAuthorized } from './errors.js';
import { route } from './route.js';

export type Access = 'public' | 'authenticated' | 'platformAdmin' | { permission: string };

export type HttpMethod = 'get' | 'post' | 'put' | 'delete';

export interface RouteSpec {
  method: HttpMethod;
  /** Express path relative to the resource, e.g. `/` or `/:key`. */
  path: string;
  access: Access;
  handler: (req: Request, res: Response) => Promise<unknown>;
}

export function describeAccess(access: Access): string {
  return typeof access === 'string' ? access : access.permission;
}

export function guard(access: Access): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (access === 'public') return next();
    const principal = req.principal;
    if (!principal) return next(unAuthenticated());
    if (access === 'authenticated') return next();
    if (access === 'platformAdmin') {
      return next(isPlatformAdmin(principal) ? undefined : unAuthorized('Platform administrator credentials are required.'));
    }
    // [A] Fineract's exact message for a missing permission.
    if (principal.tenantKey === null || !hasPermission(principal.permissions, access.permission)) {
      return next(unAuthorized(`User has no authority to: ${access.permission}`));
    }
    next();
  };
}

/** A router holding exactly these routes, each behind its access rule. */
export function routerFor(routes: readonly RouteSpec[]): Router {
  const router = express.Router();
  for (const spec of routes) {
    router[spec.method](spec.path, guard(spec.access), route(spec.handler));
  }
  return router;
}
