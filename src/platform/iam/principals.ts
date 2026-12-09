/**
 * Building principals from authenticated clients (security-tenancy §1).
 */

import { tenantDirectory } from '../tenancy/registry.js';
import type { OAuthClient } from './clients.js';
import { grantsOf } from './permissions.js';
import type { Principal } from './principal.js';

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
