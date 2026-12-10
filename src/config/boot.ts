/**
 * Start-up guards that make a misconfigured deployment fail closed (G0 security review, 2026-12-09).
 *
 * NODE_ENV defaults to `development` so that `npm run dev` works from a checkout. Compiled code
 * (dist/, the Docker image, `npm start`) must say what it is: in development MCP is on with anonymous
 * access and access tokens are signed with a throwaway key, which a forgotten NODE_ENV must never
 * switch on in a deployment. src/main.ts calls this before anything else starts.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface NodeEnvCheck {
  /** NODE_ENV as set by the environment or .env (undefined when neither sets it). */
  nodeEnv: string | undefined;
  /** True when running compiled code from dist/ rather than the TypeScript sources. */
  compiled: boolean;
}

export class BootConfigError extends Error {
  readonly name = 'BootConfigError';
}

export function runningCompiled(moduleUrl: string = import.meta.url): boolean {
  return fileURLToPath(moduleUrl).split(path.sep).includes('dist');
}

export function assertNodeEnvExplicit(check: NodeEnvCheck = { nodeEnv: process.env.NODE_ENV, compiled: runningCompiled() }): void {
  if (check.compiled && (check.nodeEnv === undefined || check.nodeEnv.trim() === '')) {
    throw new BootConfigError(
      'NODE_ENV is not set. Compiled builds must set it explicitly (production, staging, test or development): ' +
        'the development default turns on anonymous MCP and a throwaway token key'
    );
  }
}
