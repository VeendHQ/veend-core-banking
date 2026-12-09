/**
 * The authenticated caller (security-tenancy §1). IAM (P0 S7) sets `req.principal` from a verified
 * token or Basic credentials; nothing else may. Tenancy (S6) reads only `tenantKey` from it.
 */

export type ActorType = 'USER' | 'SERVICE' | 'PLATFORM';

export interface Principal {
  /** The tenant the credentials belong to; null for platform principals, which hold no tenant data access. */
  readonly tenantKey: string | null;
  readonly actorType: ActorType;
  readonly actorId: string;
  readonly permissions: readonly string[];
}
