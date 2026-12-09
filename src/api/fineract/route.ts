import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Wrap an async handler so a rejection reaches the Fineract error handler (Express 4 does not catch
 * rejected promises). Resource modules import it from here, not from router.ts, which imports them.
 */
export function route(handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}
