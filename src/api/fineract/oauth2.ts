/**
 * OAuth2 token endpoint for service clients [Extension] (security-tenancy §1, BR-PLT-07; RFC 6749 §4.4).
 *
 *   POST /fineract-provider/oauth2/token
 *   Content-Type: application/x-www-form-urlencoded     (JSON also accepted)
 *   Authorization: Basic base64(client_id:client_secret) (or client_id and client_secret in the body)
 *   grant_type=client_credentials[&scope=PLATFORM_ADMIN]
 *
 *   200 {"access_token": "...", "token_type": "Bearer", "expires_in": 600[, "scope": "..."]}
 *
 * Errors use OAuth2's shape (`{"error", "error_description"}`), not Fineract's, because OAuth2 client
 * libraries parse them. Fineract itself delegates tokens to an external authorization server, so the
 * path is ours.
 */

import express, { type Request, type Response, type Router } from 'express';
import { authenticateClient } from '../../platform/iam/clients.js';
import { issueAccessToken } from '../../platform/iam/tokens.js';
import { AuthThrottledError } from '../../platform/iam/throttle.js';
import { tenantDirectory } from '../../platform/tenancy/registry.js';
import { parseBasic } from './authenticate.js';

type OAuthError = 'invalid_request' | 'invalid_client' | 'unauthorized_client' | 'unsupported_grant_type' | 'invalid_scope';

function fail(res: Response, status: number, error: OAuthError, description: string, basicChallenge = false): void {
  if (basicChallenge) res.set('WWW-Authenticate', 'Basic realm="fineract-mod", charset="UTF-8"');
  res.status(status).set('Cache-Control', 'no-store').set('Pragma', 'no-cache').json({ error, error_description: description });
}

/** RFC 6749 §2.3.1: client_id and secret in Basic are form-urlencoded before base64. */
function formDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return undefined;
  }
}

async function token(req: Request, res: Response): Promise<void> {
  const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
  const header = req.get('authorization');
  const basic = header ? parseBasic(header) : undefined;
  if (header && !basic) return fail(res, 401, 'invalid_client', 'Unsupported client authentication.', true);
  if (basic && (body.client_id !== undefined || body.client_secret !== undefined)) {
    return fail(res, 400, 'invalid_request', 'Use one client authentication method.');
  }
  const clientId = basic ? formDecode(basic.username) : typeof body.client_id === 'string' ? body.client_id : undefined;
  const secret = basic ? formDecode(basic.password) : typeof body.client_secret === 'string' ? body.client_secret : undefined;
  if (!clientId || !secret) return fail(res, 401, 'invalid_client', 'Client authentication is required.', true);

  if (body.grant_type !== 'client_credentials') {
    return body.grant_type === undefined
      ? fail(res, 400, 'invalid_request', 'grant_type is required.')
      : fail(res, 400, 'unsupported_grant_type', 'Only client_credentials is supported.');
  }

  let client;
  try {
    client = await authenticateClient({ clientId, secret, ip: req.ip });
  } catch (err) {
    if (!(err instanceof AuthThrottledError)) throw err;
    res.set('Retry-After', String(err.retryAfterSeconds));
    return fail(res, 429, 'invalid_request', 'Too many authentication attempts. Try again later.');
  }
  if (!client) return fail(res, 401, 'invalid_client', 'Client authentication failed.', Boolean(basic));

  const requested = typeof body.scope === 'string' ? body.scope.split(' ').filter(Boolean) : [];
  if (body.scope !== undefined && typeof body.scope !== 'string') return fail(res, 400, 'invalid_request', 'scope must be a string.');
  let scopes: string[] = [];
  if (client.tenantKey === null) {
    if (requested.some((s) => !client.scopes.includes(s))) return fail(res, 400, 'invalid_scope', 'The client does not hold that scope.');
    scopes = requested.length ? requested : [...client.scopes];
  } else {
    if (requested.length) return fail(res, 400, 'invalid_scope', 'Tenant clients get permissions from their roles, not scopes.');
    const tenant = await tenantDirectory.get(client.tenantKey);
    if (!tenant || (tenant.status !== 'ACTIVE' && tenant.status !== 'SUSPENDED')) {
      return fail(res, 400, 'unauthorized_client', 'The client\'s tenant is not active.');
    }
  }

  const issued = await issueAccessToken({ clientId: client.clientId, tenantKey: client.tenantKey, scopes });
  res
    .set('Cache-Control', 'no-store')
    .set('Pragma', 'no-cache')
    .json({ access_token: issued.token, token_type: 'Bearer', expires_in: issued.expiresIn, ...(scopes.length ? { scope: scopes.join(' ') } : {}) });
}

export function createOAuth2Router(): Router {
  const router = express.Router();
  router.post('/token', express.urlencoded({ extended: false, limit: '16kb' }), express.json({ limit: '16kb' }), (req, res, next) => {
    token(req, res).catch(next);
  });
  return router;
}
