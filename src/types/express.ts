/**
 * Express type extensions
 */

import type { Request, Response, NextFunction } from 'express';
import type { Principal } from '../platform/iam/principal.js';
import type { TenantRecord } from '../platform/tenancy/registry.js';
import type { FineractResource } from '../api/fineract/resources.js';

/** Minimal cache interface (Cacheman) for request caching */
export interface RequestCache {
  get(key: string[]): Promise<unknown>;
  set(key: string[], value: unknown): Promise<unknown>;
  del(key: string[]): Promise<unknown>;
}

/* eslint-disable @typescript-eslint/no-namespace -- Express type augmentation requires namespace for declaration merging */
declare global {
  namespace Express {
    interface Request {
      accountId?: string;
      appId?: string;
      developer?: string;
      requestId?: string;
      cache?: RequestCache;
      cacheKey?: string[];
      param?: (key: string, defaultValue?: unknown) => string;
      _required?: string[];
      /** The authenticated caller, set by IAM (S7) only. */
      principal?: Principal;
      /** The caller's tenant, set by resolveTenant from the principal (S6). */
      tenant?: TenantRecord;
      /** The resources the Fineract router serves (set by createFineractRouter), for `/batches`. */
      fineractResources?: readonly FineractResource[];
    }

    interface Response {
      ok: (data: unknown, fromCache?: boolean, extraData?: unknown) => void;
      badRequest: (error?: unknown, message?: string) => void;
      unauthorized: (error?: unknown) => void;
      forbidden: (error?: unknown) => void;
      notFound: (error?: unknown) => void;
      unprocessable: (error?: unknown) => void;
      serverError: (error?: unknown) => void;
    }
  }
}
/* eslint-enable @typescript-eslint/no-namespace */

export type ExpressRequest = Request;
export type ExpressResponse = Response;
export type ExpressNext = NextFunction;

export interface RouteHandler {
  (req: Request, res: Response, next: NextFunction): void | Promise<void>;
}
