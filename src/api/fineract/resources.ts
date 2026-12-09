/**
 * The Fineract resources served under /fineract-provider/api/v1. Each slice that implements a resource
 * adds it here (engineering hand-off §5.1). Paths are Fineract's, as-is (`/authentication`,
 * `/businessdate`, `/clients`, ...); extensions follow api-design §3 and set `extension: true`.
 * Resources Fineract has that are out of scope (api-design §2) are simply absent: they get 404.
 */

import type { Router } from 'express';

export interface FineractResource {
  /** Path under /api/v1, starting with a slash, for example `/businessdate`. */
  path: string;
  router: Router;
  /** True for a Fineract-Mod extension (marked `x-fineract-mod-extension` in the OpenAPI document). */
  extension?: boolean;
}

export const FINERACT_RESOURCES: readonly FineractResource[] = [];
