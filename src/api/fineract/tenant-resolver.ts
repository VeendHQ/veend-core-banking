/**
 * Tenant resolution for API requests (FR-PLT-03, security-tenancy §4 "Resolution", ADR-003).
 *
 * The tenant comes from the authenticated principal only. Fineract's tenant header
 * (`Fineract-Platform-TenantId`, or the `tenantIdentifier` query parameter Fineract also accepts) is
 * optional; when present it must name the principal's tenant.
 *
 * | Situation                                              | Response                                   |
 * |--------------------------------------------------------|--------------------------------------------|
 * | No principal                                           | 401 `error.msg.not.authenticated`          |
 * | Platform principal (no tenant) on a tenant route       | 403 `error.msg.not.authorized`             |
 * | Header or query names another tenant                   | 403 `error.msg.not.authorized`             |
 * | Principal's tenant unknown, PROVISIONING or CLOSED     | 401 `error.msg.invalid.tenant.identifier`  |
 * | Tenant SUSPENDED and the method is not a read          | 403 domain rule `error.msg.tenant.suspended` |
 * | Otherwise                                              | `req.tenant` set, next()                   |
 *
 * Handlers then open their transaction with `withTenantTx(req.tenant.key, ...)`, which runs under the
 * tenant's DB role, so even a bug that picks the wrong id cannot read another tenant's schema.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { tenantDirectory, type TenantRecord } from '../../platform/tenancy/registry.js';
import { domainRuleViolation, invalidTenantIdentifier, unAuthenticated, unAuthorized } from './errors.js';

export const TENANT_HEADER = 'Fineract-Platform-TenantId';
export const TENANT_QUERY_PARAMETER = 'tenantIdentifier';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface ResolveTenantOptions {
  lookup?: (key: string) => Promise<TenantRecord | undefined>;
}

/** The tenant the request names, if any: the header first, then Fineract's query parameter. */
export function requestedTenant(req: Request): string | undefined {
  const header = req.get(TENANT_HEADER);
  if (header !== undefined) return header.trim();
  const query = req.query[TENANT_QUERY_PARAMETER];
  return typeof query === 'string' ? query.trim() : Array.isArray(query) ? String(query[0]).trim() : undefined;
}

export function resolveTenant(options: ResolveTenantOptions = {}): RequestHandler {
  const lookup = options.lookup ?? ((key: string) => tenantDirectory.get(key));

  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const principal = req.principal;
      if (!principal) return next(unAuthenticated());
      if (!principal.tenantKey) {
        return next(unAuthorized('Platform credentials cannot be used for tenant resources.'));
      }
      const requested = requestedTenant(req);
      if (requested !== undefined && requested !== principal.tenantKey) {
        return next(unAuthorized('The tenant identifier does not match the authenticated credentials.'));
      }
      const tenant = await lookup(principal.tenantKey);
      if (!tenant || tenant.status === 'PROVISIONING' || tenant.status === 'CLOSED') {
        return next(invalidTenantIdentifier());
      }
      if (tenant.status === 'SUSPENDED' && !READ_METHODS.has(req.method)) {
        return next(domainRuleViolation('error.msg.tenant.suspended', 'The tenant is suspended: only reads are allowed.'));
      }
      req.tenant = tenant;
      next();
    } catch (err) {
      next(err);
    }
  };
}
