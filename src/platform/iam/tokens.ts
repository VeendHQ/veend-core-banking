/**
 * OAuth2 access tokens for service clients (security-tenancy §1, BR-PLT-07).
 *
 * JWT, HS256, 10 minutes. Header `typ: at+jwt` and `kid` (key fingerprint). Claims:
 * `iss` and `aud` "fineract-mod", `sub` and `client_id` the client, `tenant` its tenant key (null for a
 * platform client), `scope` (space-separated, RFC 9068; platform clients only), `jti`, `iat`, `exp`.
 *
 * Verification accepts HS256 only (no `none`, no RSA/HMAC confusion), checks issuer, audience, type and
 * expiry (30 s clock tolerance), and the key by `kid`: the current key, or the previous one during a
 * key rotation (AUTH_TOKEN_PREVIOUS_SIGNING_KEY).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTHeaderParameters } from 'jose';
import config from '../../config/index.js';

export const TOKEN_TTL_SECONDS = 600;
export const TOKEN_ISSUER = 'fineract-mod';
export const TOKEN_AUDIENCE = 'fineract-mod';
const TOKEN_TYPE = 'at+jwt';
const ALGORITHM = 'HS256';

export interface AccessTokenClaims {
  clientId: string;
  tenantKey: string | null;
  scopes: string[];
}

export class TokenError extends Error {
  readonly name = 'TokenError';
}

interface SigningKey {
  kid: string;
  secret: Uint8Array;
}

function signingKey(material: string): SigningKey {
  return { kid: createHash('sha256').update(material).digest('hex').slice(0, 16), secret: new TextEncoder().encode(material) };
}

let ephemeral: string | undefined;

/** Fails in production when no signing key is configured ("boot fails if a required secret is missing"). */
export function assertTokenKeysConfigured(): void {
  if (config.env === 'production' && !config.auth.tokenSigningKey) {
    throw new Error('AUTH_TOKEN_SIGNING_KEY is required in production (at least 32 characters)');
  }
}

function keys(): { current: SigningKey; previous?: SigningKey } {
  assertTokenKeysConfigured();
  ephemeral ??= randomBytes(32).toString('base64url');
  const current = signingKey(config.auth.tokenSigningKey ?? ephemeral);
  const previous = config.auth.previousTokenSigningKey ? signingKey(config.auth.previousTokenSigningKey) : undefined;
  return { current, previous };
}

export async function issueAccessToken(claims: AccessTokenClaims): Promise<{ token: string; expiresIn: number }> {
  const { current } = keys();
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = { client_id: claims.clientId, tenant: claims.tenantKey };
  if (claims.scopes.length) payload.scope = claims.scopes.join(' ');
  const token = await new SignJWT(payload)
    .setProtectedHeader({ alg: ALGORITHM, typ: TOKEN_TYPE, kid: current.kid })
    .setIssuer(TOKEN_ISSUER)
    .setAudience(TOKEN_AUDIENCE)
    .setSubject(claims.clientId)
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + TOKEN_TTL_SECONDS)
    .sign(current.secret);
  return { token, expiresIn: TOKEN_TTL_SECONDS };
}

export async function verifyAccessToken(token: string): Promise<AccessTokenClaims> {
  const { current, previous } = keys();
  try {
    const { payload } = await jwtVerify(
      token,
      (header: JWTHeaderParameters) => {
        const key = [current, previous].find((k) => k && k.kid === header.kid);
        if (!key) throw new TokenError('unknown signing key');
        return key.secret;
      },
      { issuer: TOKEN_ISSUER, audience: TOKEN_AUDIENCE, algorithms: [ALGORITHM], typ: TOKEN_TYPE, clockTolerance: 30, requiredClaims: ['exp', 'iat', 'sub'] }
    );
    const { sub, client_id: clientId, tenant, scope } = payload as Record<string, unknown>;
    if (typeof sub !== 'string' || clientId !== sub || !(tenant === null || typeof tenant === 'string')) {
      throw new TokenError('malformed claims');
    }
    if (scope !== undefined && typeof scope !== 'string') throw new TokenError('malformed scope');
    const scopes = typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [];
    return { clientId: sub, tenantKey: tenant as string | null, scopes };
  } catch (err) {
    throw err instanceof TokenError ? err : new TokenError(err instanceof Error ? err.message : 'invalid token');
  }
}
