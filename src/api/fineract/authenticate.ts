/**
 * Authentication for /api/v1 (FR-PLT-02, security-tenancy §1, api-design §2 "Auth").
 *
 *   Authorization: Bearer <access token>     OAuth2 client credentials (POST /fineract-provider/oauth2/token)
 *   Authorization: Basic base64(user:secret)  Fineract compat: allow-listed clients from allow-listed IPs
 *
 * A valid credential sets `req.principal`; a missing one leaves it unset (each route's access rule then
 * answers 401 where it needs a caller); a present but invalid one is 401 at once, even on public
 * routes. Whatever an earlier middleware put in `req.principal` is discarded first.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { authenticateClient } from '../../platform/iam/clients.js';
import { principalForBearer, principalForClient } from '../../platform/iam/principals.js';
import { unAuthenticated } from './errors.js';

/** `Basic` credentials as Fineract sends them: base64 of `username:password` (the password may contain `:`). */
export function parseBasic(header: string): { username: string; password: string } | undefined {
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon <= 0) return undefined;
  return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

export function authenticate(): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    req.principal = undefined;
    const header = req.get('authorization');
    if (header === undefined || header.trim() === '') return next();
    try {
      const bearer = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header.trim());
      if (bearer) {
        const principal = await principalForBearer(bearer[1]);
        if (!principal) return next(unAuthenticated());
        req.principal = principal;
        return next();
      }
      const basic = parseBasic(header);
      if (basic) {
        const client = await authenticateClient({ basicUsername: basic.username, secret: basic.password, ip: req.ip });
        if (!client) return next(unAuthenticated());
        req.principal = await principalForClient(client, 'BASIC');
        return next();
      }
      next(unAuthenticated());
    } catch (err) {
      next(err);
    }
  };
}
