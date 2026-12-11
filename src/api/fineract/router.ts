/**
 * The Fineract API (ADR-012): everything under /fineract-provider.
 *
 *   /fineract-provider/actuator/health[/liveness|/readiness]   Spring actuator probes
 *   /fineract-provider/oauth2/token                            OAuth2 client credentials [Extension]
 *   /fineract-provider/api/v1/<resource>                       Fineract resources, added slice by slice; a
 *                                                              capability's only under a profile enabling it
 *   anything else under /fineract-provider                     404 in Fineract's error shape
 *
 * Every /api/v1 request goes: authenticate (S7) → tenant resolver (S6, tenant-scoped resources) → the
 * route's access rule (access.ts) → handler. Every error leaves as `ApiGlobalErrorResponse` with
 * Fineract's status codes (errors.ts). The command bus (S8) plugs in behind the handlers.
 */

import express, { type NextFunction, type Request, type RequestHandler, type Response, type Router } from 'express';
import { routerFor } from './access.js';
import { createActuatorRouter, type ActuatorOptions } from './actuator.js';
import { authenticate } from './authenticate.js';
import { fineractErrorHandler, fineractNotFound } from './error-handler.js';
import { payloadTooLarge } from './errors.js';
import { createOAuth2Router } from './oauth2.js';
import { activeProfile, type DeploymentProfile } from '../../config/profiles.js';
import { FINERACT_RESOURCES, resourcesFor, type FineractResource } from './resources.js';
import { resolveTenant } from './tenant-resolver.js';

/** Largest request body the Fineract API accepts. [A] Fineract sets no limit of its own; revisit with /imports. */
export const FINERACT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface FineractRouterOptions {
  /** Resources to serve under /api/v1 (default: FINERACT_RESOURCES), filtered by the profile. */
  resources?: readonly FineractResource[];
  /** The deployment profile whose capabilities are served (default: DEPLOYMENT_PROFILE, S12). */
  profile?: DeploymentProfile;
  actuator?: ActuatorOptions;
  /** Runs before every tenant-scoped resource (default: resolveTenant()). */
  tenantResolver?: RequestHandler;
  /** Sets req.principal for /api/v1 (default: authenticate()); tests substitute a fake. */
  authenticator?: RequestHandler;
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
  base.use('/oauth2', createOAuth2Router());

  const api = express.Router();
  api.use(options.authenticator ?? authenticate());
  const tenantResolver = options.tenantResolver ?? resolveTenant();
  const mounted = resourcesFor(options.profile ?? activeProfile(), options.resources ?? FINERACT_RESOURCES);
  // `/batches` serves its items with the routes mounted here (batches.ts).
  api.use((req, _res, next) => {
    req.fineractResources = mounted;
    next();
  });
  for (const resource of mounted) {
    const router = resource.routes ? routerFor(resource.routes) : resource.router;
    if (!router) throw new Error(`Fineract resource ${resource.path} has neither routes nor a router`);
    if ((resource.scope ?? 'tenant') === 'tenant') api.use(resource.path, tenantResolver, router);
    else api.use(resource.path, router);
  }
  base.use('/api/v1', api);

  base.use(fineractNotFound);
  base.use(fineractErrorHandler);
  return base;
}
