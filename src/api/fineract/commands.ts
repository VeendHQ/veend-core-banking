/**
 * Fineract write routes backed by the command bus (ADR-005, ADR-012; api-design §2 "Idempotency").
 *
 *   commandRoute({ method: 'post', path: '/', command: 'CREATE_CLIENT', input: (req) => req.body })
 *
 * gives a RouteSpec whose access rule is the command's permission (so the route table and the bus agree),
 * passes the `Idempotency-Key` header to the bus, and answers with the command's exact response text,
 * marking replays with `x-served-from-cache: true` as Fineract does.
 */

import type { Request, Response } from 'express';
import { commandBus, type CommandBus, type CommandOutcome } from '../../platform/commands/bus.js';
import { commandRegistry, type CommandRegistry } from '../../platform/commands/define.js';
import type { HttpMethod, RouteSpec } from './access.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { unAuthenticated } from './errors.js';

export const SERVED_FROM_CACHE_HEADER = 'x-served-from-cache';

export interface CommandRouteOptions {
  method: HttpMethod;
  path: string;
  command: string;
  /** The command input from the request; defaults to the JSON body. */
  input?: (req: Request) => unknown;
  /** For tests: another bus or registry. */
  bus?: CommandBus;
  registry?: CommandRegistry;
}

export function commandRoute(options: CommandRouteOptions): RouteSpec {
  const definition = (options.registry ?? commandRegistry).get(options.command);
  const bus = options.bus ?? commandBus;
  const input = options.input ?? ((req: Request) => (req.body as unknown) ?? {});
  return {
    method: options.method,
    path: options.path,
    access: { permission: definition.permission },
    handler: async (req, res) => {
      if (!req.principal) throw unAuthenticated();
      const outcome = await bus.execute(definition.type, input(req), {
        principal: req.principal,
        idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER)
      });
      sendCommandOutcome(res, outcome);
    }
  };
}

/** Answer with a command's exact response text, marking replays as Fineract does. */
export function sendCommandOutcome(res: Response, outcome: CommandOutcome): void {
  if (outcome.servedFromCache) res.set(SERVED_FROM_CACHE_HEADER, 'true');
  res.status(outcome.status).type('application/json').send(outcome.json);
}
