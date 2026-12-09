/**
 * Authentication for the /mcp routes (G8, ADR-008).
 *
 * - MCP disabled: every /mcp route answers 404, so a production deployment does not even reveal it.
 * - Token configured (MCP_AUTH_TOKEN): `Authorization: Bearer <token>` is required, compared in constant time.
 * - No token: allowed only outside production (local development and tests).
 *
 * Interim: IAM (P0 S7) replaces the shared token with an authenticated platform-admin principal.
 */

import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import config from '../config/index.js';

export interface McpAuthPolicy {
  enabled: boolean;
  token?: string;
  production: boolean;
}

function sameSecret(given: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createMcpAuth(policy: () => McpAuthPolicy) {
  return function mcpAuth(req: Request, res: Response, next: NextFunction): void {
    const { enabled, token, production } = policy();
    if (!enabled) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (!token) {
      if (production) {
        res.status(403).json({ error: 'MCP requires MCP_AUTH_TOKEN in production' });
        return;
      }
      next();
      return;
    }
    const header = req.get('authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match || !sameSecret(match[1].trim(), token)) {
      res.set('WWW-Authenticate', 'Bearer realm="mcp"').status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  };
}

export default createMcpAuth(() => ({
  enabled: config.enableMcp,
  token: config.mcpAuthToken,
  production: config.env === 'production'
}));
