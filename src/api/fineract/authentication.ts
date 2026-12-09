/**
 * `POST /authentication` and `GET /userdetails` (Fineract [V], api-design §2 "Auth", platform-core §6).
 *
 * `/authentication` checks a Basic username and password, which here belong to an allow-listed service
 * client (security-tenancy §1), and answers like Fineract: the `base64EncodedAuthenticationKey` to send
 * as `Authorization: Basic ...` on later calls, with the caller's roles and permissions. Human users sign
 * in through OIDC once the identity provider is chosen (platform-core §14).
 *
 * [A version] Older Fineract releases took username and password as query parameters; we accept the JSON
 * body only, so credentials never land in URLs or access logs.
 */

import { authenticateClient } from '../../platform/iam/clients.js';
import { principalForClient } from '../../platform/iam/principals.js';
import type { Principal } from '../../platform/iam/principal.js';
import { tenantDirectory } from '../../platform/tenancy/registry.js';
import type { RouteSpec } from './access.js';
import { invalidTenantIdentifier, parameterError, unAuthenticated, unAuthorized, validationErrors } from './errors.js';
import { requestedTenant } from './tenant-resolver.js';

export function userData(principal: Principal) {
  return {
    username: principal.username ?? principal.actorId,
    authenticated: true,
    roles: (principal.roles ?? []).map((r) => ({ id: r.id, name: r.name, description: r.description ?? '' })),
    permissions: [...principal.permissions],
    shouldRenewPassword: false,
    isTwoFactorAuthenticationRequired: false
  };
}

export const AUTHENTICATION_ROUTES: readonly RouteSpec[] = [
  {
    method: 'post',
    path: '/',
    access: 'public',
    handler: async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const missing = (['username', 'password'] as const).filter((k) => typeof body[k] !== 'string' || body[k] === '');
      if (missing.length) {
        throw validationErrors(
          missing.map((k) => parameterError(`validation.msg.authentication.${k}.cannot.be.blank`, `The parameter \`${k}\` is mandatory.`, k))
        );
      }
      const username = body.username as string;
      const password = body.password as string;
      const client = await authenticateClient({ basicUsername: username, secret: password, ip: req.ip });
      if (!client || !client.tenantKey) throw unAuthenticated();

      const requested = requestedTenant(req);
      if (requested !== undefined && requested !== client.tenantKey) {
        throw unAuthorized('The tenant identifier does not match the authenticated credentials.');
      }
      const tenant = await tenantDirectory.get(client.tenantKey);
      if (!tenant || (tenant.status !== 'ACTIVE' && tenant.status !== 'SUSPENDED')) throw invalidTenantIdentifier();

      const principal = await principalForClient(client, 'BASIC');
      res.json({
        ...userData(principal),
        base64EncodedAuthenticationKey: Buffer.from(`${username}:${password}`, 'utf8').toString('base64')
      });
    }
  }
];

export const USERDETAILS_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: 'authenticated',
    handler: async (req, res) => {
      res.json(userData(req.principal as Principal));
    }
  }
];
