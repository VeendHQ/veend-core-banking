/**
 * Building principals from authenticated clients (security-tenancy §1).
 */

import { tenantDirectory } from '../tenancy/registry.js';
import { findClient, type OAuthClient } from './clients.js';
import { grantsOf } from './permissions.js';
import type { Principal } from './principal.js';
import { TokenError, verifyAccessToken } from './tokens.js';

/**
 * A tenant client gets the permissions of the roles it holds in its tenant (none while the tenant is
 * not serving: the tenant resolver refuses such requests anyway). A platform client gets its scopes,
 * narrowed to `requestedScopes` when given (a token issued for fewer scopes).
 */
export async function principalForClient(
  client: OAuthClient,
  via: 'BASIC' | 'BEARER',
  requestedScopes?: readonly string[]
): Promise<Principal> {
  if (client.tenantKey === null) {
    const scopes = requestedScopes ? client.scopes.filter((s) => requestedScopes.includes(s)) : client.scopes;
    return Object.freeze({ tenantKey: null, actorType: 'PLATFORM', actorId: client.clientId, permissions: Object.freeze([...scopes]), roles: [], via });
  }
  const tenant = await tenantDirectory.get(client.tenantKey);
  const serving = tenant?.status === 'ACTIVE' || tenant?.status === 'SUSPENDED';
  const grants = serving ? await grantsOf(client.tenantKey, 'SERVICE', client.clientId) : { roles: [], permissions: [] };
  return Object.freeze({
    tenantKey: client.tenantKey,
    actorType: 'SERVICE',
    actorId: client.clientId,
    permissions: grants.permissions,
    roles: grants.roles,
    via,
    ...(via === 'BASIC' && client.legacyBasicUsername ? { username: client.legacyBasicUsername } : {})
  });
}

/**
 * The principal an access token proves, or undefined when the token is invalid, expired, or its client
 * is gone, deactivated or moved tenant. A deactivated client's tokens stop working within the client
 * lookup cache TTL (30 s), not at expiry.
 */
export async function principalForBearer(token: string): Promise<Principal | undefined> {
  let claims;
  try {
    claims = await verifyAccessToken(token);
  } catch (err) {
    if (err instanceof TokenError) return undefined;
    throw err;
  }
  const client = await findClient(claims.clientId);
  if (!client || !client.active || client.tenantKey !== claims.tenantKey) return undefined;
  return principalForClient(client, 'BEARER', claims.scopes);
}
