/**
 * Authentication for the /mcp routes (G8, ADR-008 amendment 2026-12-09 "MCP on platform-admin tokens").
 *
 * - MCP disabled: every /mcp route answers 404, so a deployment does not even reveal it.
 * - Otherwise `Authorization: Bearer <access token>` of a platform client holding the PLATFORM_ADMIN
 *   scope is required (POST /fineract-provider/oauth2/token; S7). Tenant clients get 403.
 * - Without credentials, only local development and tests (NODE_ENV development or test) are let in;
 *   credentials that are sent must be valid there too.
 */

import type { NextFunction, Request, Response } from 'express';
import config from '../config/index.js';
import { isPlatformAdmin, type Principal } from '../platform/iam/principal.js';
import { principalForBearer } from '../platform/iam/principals.js';

export interface McpAuthPolicy {
  enabled: boolean;
  /** Let requests without credentials through (local development and tests only). */
  anonymousAllowed: boolean;
}

export type BearerVerifier = (token: string) => Promise<Principal | undefined>;

export function anonymousMcpAllowed(nodeEnv: string): boolean {
  return nodeEnv === 'development' || nodeEnv === 'test';
}

export function createMcpAuth(policy: () => McpAuthPolicy, verify: BearerVerifier = principalForBearer) {
  return async function mcpAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
    const { enabled, anonymousAllowed } = policy();
    if (!enabled) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const header = req.get('authorization');
    if (header === undefined && anonymousAllowed) return next();

    const challenge = () =>
      res.set('WWW-Authenticate', 'Bearer realm="mcp", scope="PLATFORM_ADMIN"').status(401).json({ error: 'Unauthorized' });
    const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec((header ?? '').trim());
    if (!match) {
      challenge();
      return;
    }
    try {
      const principal = await verify(match[1]);
      if (!principal) {
        challenge();
        return;
      }
      if (!isPlatformAdmin(principal)) {
        res.status(403).json({ error: 'MCP needs a platform administrator (PLATFORM_ADMIN scope)' });
        return;
      }
      req.principal = principal;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export default createMcpAuth(() => ({
  enabled: config.enableMcp,
  anonymousAllowed: anonymousMcpAllowed(config.env)
}));
