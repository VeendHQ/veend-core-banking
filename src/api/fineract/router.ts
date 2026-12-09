/**
 * The Fineract API (ADR-012): everything under /fineract-provider.
 *
 *   /fineract-provider/actuator/health[/liveness|/readiness]   Spring actuator probes
 *   /fineract-provider/api/v1/<resource>                       Fineract resources, added slice by slice
 *   anything else under /fineract-provider                     404 in Fineract's error shape
 *
 * Every error leaves as `ApiGlobalErrorResponse` with Fineract's status codes (errors.ts). Tenant-scoped
 * resources run behind the tenant resolver (S6, tenant-resolver.ts); authentication (S7) and the command
 * bus (S8) plug in here as those slices land.
 */

import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import { createActuatorRouter, type ActuatorOptions } from './actuator.js';
import { fineractErrorHandler, fineractNotFound } from './error-handler.js';
import { payloadTooLarge } from './errors.js';
import { FINERACT_RESOURCES, type FineractResource } from './resources.js';
import { resolveTenant } from './tenant-resolver.js';

/** Largest request body the Fineract API accepts. [A] Fineract sets no limit of its own; revisit with /imports. */
export const FINERACT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface FineractRouterOptions {
  /** Resources to serve under /api/v1 (default: FINERACT_RESOURCES). */
  resources?: readonly FineractResource[];
  actuator?: ActuatorOptions;
  /** Runs before every tenant-scoped resource (default: resolveTenant()). */
  tenantResolver?: RequestHandler;
}

export { route } from './route.js';

function limitBodySize(req: Request, _res: Response, next: NextFunction): void {
  const length = Number(req.get('content-length') ?? 0);
  next(length > FINERACT_MAX_BODY_BYTES ? payloadTooLarge(FINERACT_MAX_BODY_BYTES) : undefined);
}

/** The router mounted at FINERACT_BASE_PATH. */
export function createFineractRouter(options: FineractRouterOptions = {}): Router {
  const base = express.Router();
  base.use(limitBodySize);
  base.use('/actuator', createActuatorRouter(options.actuator));

  const api = express.Router();
  const tenantResolver = options.tenantResolver ?? resolveTenant();
  for (const resource of options.resources ?? FINERACT_RESOURCES) {
    if ((resource.scope ?? 'tenant') === 'tenant') api.use(resource.path, tenantResolver, resource.router);
    else api.use(resource.path, resource.router);
  }
  base.use('/api/v1', api);

  base.use(fineractNotFound);
  base.use(fineractErrorHandler);
  return base;
}
