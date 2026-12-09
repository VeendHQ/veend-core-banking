/**
 * The authenticated caller (security-tenancy §1). The API's authenticator (S7,
 * src/api/fineract/authenticate.ts) sets `req.principal` from a verified token or Basic credentials;
 * nothing else may. Tenancy reads only `tenantKey` from it.
 */

import type { RoleSummary } from './permissions.js';

export type ActorType = 'USER' | 'SERVICE' | 'PLATFORM';

export interface Principal {
  /** The tenant the credentials belong to; null for platform principals, which hold no tenant data access. */
  readonly tenantKey: string | null;
  readonly actorType: ActorType;
  /** Client id (SERVICE, PLATFORM) or user id (USER). */
  readonly actorId: string;
  /** Permission codes (tenant principals) or scopes (platform principals, e.g. PLATFORM_ADMIN). */
  readonly permissions: readonly string[];
  /** Tenant roles behind `permissions`. */
  readonly roles?: readonly RoleSummary[];
  /** How the caller proved who it is. */
  readonly via?: 'BASIC' | 'BEARER';
  /** The Basic username (Fineract compat), when that is how the caller signed in. */
  readonly username?: string;
}

export const PLATFORM_ADMIN = 'PLATFORM_ADMIN';

export function isPlatformAdmin(principal: Principal | undefined): boolean {
  return principal?.actorType === 'PLATFORM' && principal.tenantKey === null && principal.permissions.includes(PLATFORM_ADMIN);
}
