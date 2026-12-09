import express, { Router } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import response from '../services/response/index.js';
import encryption from '../services/encryption/index.js';
import log, { errorHandler } from '../services/logger/index.js';
import me from '../../package.json' with { type: 'json' };
import initialize from './initialize.js';
import config from '../config/index.js';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { RedisStore } from 'rate-limit-redis';
import _ from 'lodash';
import bodyParser from 'body-parser';
import cors from 'cors';
import hpp from 'hpp';
import contentLength from 'express-content-length-validator';
import fnv from 'fnv-plus';
import RedisCache from '../services/cache/redis-cache.js';
import queue from '../services/queue/index.js';
import fs from 'fs';
import shortId from 'shortid';
import nocache from 'nocache';
import { ExpressRequest, ExpressResponse, ExpressNext } from '../types/express.js';
import health from './health.js';
import mcp from './mcp.js';
import { latestVersionModules, parseRouteFile, type RouteFile } from '../services/routing/versions.js';
import { FINERACT_BASE_PATH, isFineractPath } from '../api/fineract/paths.js';
import { loggableBody, redactUrl } from '../platform/logging/redact.js';
import { createFineractRouter } from '../api/fineract/router.js';
import { fineractErrorHandler } from '../api/fineract/error-handler.js';
import { tooManyRequests } from '../api/fineract/errors.js';

/** A client-supplied X-Request-Id we echo back (api-design §2 "Tracing"); anything else is replaced. */
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_CONTENT_LENGTH_ACCEPTED = parseInt(config.maxContentLength || '9999', 10);
/** Max wait for Redis in middleware (cache get / rate limit); after this we call next() to avoid blocking. */
const REDIS_MIDDLEWARE_TIMEOUT_MS = 5000;

/**
 * Create and configure the router. Uses dynamic import() for optional Redis so we stay ESM-only.
 */
async function createRouter(): Promise<Router> {
  const router: Router = express.Router();

  let redisClient: unknown = null;
  try {
    const db = await import('../services/database/index.js');
    const def = db.default as { redis?: unknown } | undefined;
    redisClient = def?.redis ?? null;
  } catch {
    log.warn('Redis client not available, rate limiting may not work');
  }

  type RedisV4Client = {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, options?: { PX?: number }): Promise<unknown>;
    del(key: string): Promise<number>;
    sendCommand(args: string[]): Promise<unknown>;
  };
  const redis = redisClient as RedisV4Client | null;

  // Load routes. Comes with versioning. unversioned routes should be named like 'user.ts'
  // versioned files or routes should be named as user.v1.ts.
  // The versioned routes will be available at /v1/routename or as the route version reads
  // The latest version will also be loaded on the default route /routename
  interface RouterWithLoadRoutes extends Router {
    _loadRoutes: (routeFiles: string[]) => Promise<Record<string, Router>>;
    _sanitizeRequestUrl: (req: ExpressRequest) => string;
    _allRequestData: (req: ExpressRequest, res: ExpressResponse, next: ExpressNext) => void;
    _APICache: (req: ExpressRequest, res: ExpressResponse, next: ExpressNext) => void;
    _redisAvailable?: boolean;
  }
  (router as RouterWithLoadRoutes)._redisAvailable = !!redisClient;

  (router as RouterWithLoadRoutes)._loadRoutes = async function (routeFiles: string[]): Promise<Record<string, Router>> {
    const ourRoutes: Record<string, Router> = {};
    const parsed = routeFiles
      .map(parseRouteFile)
      .filter((f): f is RouteFile => f !== null && f.name !== 'index' && f.name !== 'initialize');

    // Import every route module (in parallel), keyed by module name: users, users.v1, users.v2 ...
    await Promise.all(
      parsed.map(async (f) => {
        try {
          const routeModule = await import('./' + f.module + '.js');
          ourRoutes[f.module] = routeModule.default as Router;
        } catch (err: unknown) {
          log.error(`Failed to load route ${f.module}:`, err);
          // Continue loading other routes even if one fails
        }
      })
    );

    // Mount in a stable order: unversioned at '/', each version at '/vN', then the highest version at '/'.
    for (const f of [...parsed].sort((a, b) => a.module.localeCompare(b.module))) {
      const handler = ourRoutes[f.module];
      if (!handler) continue;
      router.use(f.version === undefined ? '/' : '/v' + f.version, handler);
    }
    for (const module of latestVersionModules(parsed).values()) {
      const handler = ourRoutes[module];
      if (handler) router.use('/', handler);
    }

    return ourRoutes;
  };
  
  (router as RouterWithLoadRoutes)._sanitizeRequestUrl = function (req: ExpressRequest): string {
    // The URL as received. (Formatting originalUrl as a pathname used to escape its '?', so the query
    // string slipped past redaction.) N11: sensitive query values (password, token, bvn, ...) are redacted.
    return redactUrl(`${req.protocol}://${req.hostname}${req.originalUrl || req.url}`);
  };
  
  (router as RouterWithLoadRoutes)._allRequestData = function (req: ExpressRequest, _res: ExpressResponse, next: ExpressNext): void {
    const requestData: Record<string, unknown> = {};
    req.param = function (key: string, defaultValue?: unknown): string {
      const newRequestData = _.assignIn(requestData, req.params, req.body, req.query);
      if (newRequestData[key] !== undefined && newRequestData[key] !== null) {
        return String(newRequestData[key]);
      }
      if (defaultValue !== undefined && defaultValue !== null) {
        return String(defaultValue);
      }
      return '';
    };
    next();
  };
  
  (router as RouterWithLoadRoutes)._APICache = function (req: ExpressRequest, res: ExpressResponse, next: ExpressNext): void {
    // G10: financial reads are never served from cache (a stale balance after a repayment is a defect).
    if (isFineractPath(req.originalUrl)) {
      next();
      return;
    }
    if (!redis) {
      log.warn('Redis not available, caching disabled');
      next();
      return;
    }
    const ttlSeconds = parseInt(config.backendCacheExpiry || '90', 10);
    req.cache = new RedisCache({ client: redis, prefix: me.name, ttlSeconds });
    // Tell Frontend to Cache responses
    res.set({ 'Cache-Control': 'private, max-age=' + config.frontendCacheExpiry + '' });
  
    const key: string[] = [];
    key.push(req.url);
    key.push(req.ip ?? '');
    key.push(String(req.get('user-agent') ?? ''));
    if (req.accountId) {
      key.push(req.accountId);
    }
    req.cacheKey = key;
    // Remember to delete cache when you get a POST call
    // Only cache GET calls
    if (req.method === 'GET') {
      const cacheGetWithTimeout = Promise.race([
        req.cache.get(req.cacheKey),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), REDIS_MIDDLEWARE_TIMEOUT_MS))
      ]);
      cacheGetWithTimeout
        .then((resp: unknown) => {
          if (!resp) {
            next();
          } else {
            res.ok?.(resp, true);
          }
        })
        .catch((err: Error) => {
          log.error('Failed to get cached data: ', err);
          next();
        });
    } else {
      if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
        req.cache.del(req.cacheKey)
          .then(() => { })
          .catch((err: Error) => {
            log.error('Failed to delete cached data: ', err);
            // Don't block the call because of this failure.
          }); // No delays
      }
      next();
    }
  };
  
  router.use(helmet());
  router.use(cors());
  router.options('*', cors());
  router.use(bodyParser.urlencoded({ extended: false }));
  router.use(bodyParser.json({ limit: '50mb' }));
  router.use(bodyParser.raw({ limit: '50mb' }));
  router.use(bodyParser.text({ limit: '50mb' }));
  
  // Log requests here
  router.use((req: ExpressRequest, res: ExpressResponse, next: ExpressNext) => {
    const ipAddress = req.ip || '127.0.0.1';
    const clientRequestId = req.get('x-request-id');
    req.requestId = clientRequestId && CLIENT_REQUEST_ID.test(clientRequestId)
      ? clientRequestId
      : fnv.hash(shortId.generate() + Math.floor(100000 + Math.random() * 900000) + '' + Date.now() + '' + ipAddress, 128).str();
    res.set('X-Request-Id', req.requestId);
  
    const requestUrl = (router as RouterWithLoadRoutes)._sanitizeRequestUrl(req);
    const reqLog = {
      RequestId: req.requestId,
      ipAddress: ipAddress,
      url: requestUrl,
      method: req.method,
      // N11: no body at all on the Fineract API; elsewhere a copy with secrets and personal data redacted.
      body: loggableBody(req.body, isFineractPath(req.originalUrl)),
      app: req.appId,
      user: req.accountId,
      device: req.get('user-agent') || '',
      createdAt: new Date()
    };
  
    // Dump it in the queue (fire-and-forget; do not await so request continues immediately)
    queue.create('logRequest', reqLog)
      .save()
      .catch((err: unknown) => log.error('Request log queue save failed:', err));

    // No body, IP or device at info level (operations.md "Logs").
    log.info('request', { requestId: req.requestId, method: req.method, url: requestUrl });
    next();
  });
  
  // load response handlers
  router.use(response);
  // Watch for encrypted requests
  router.use(encryption.interpreter);
  router.use(hpp());
  // max size accepted for the content-length; the Fineract API applies its own limit, in its error shape
  const validateContentLength = contentLength.validateMax({ max: MAX_CONTENT_LENGTH_ACCEPTED, status: 400, message: 'Stop! Maximum content length exceeded.' });
  router.use((req: ExpressRequest, res: ExpressResponse, next: ExpressNext) => {
    if (isFineractPath(req.originalUrl)) {
      next();
      return;
    }
    validateContentLength(req, res, next);
  });
  // add the param function to request object
  router.use((router as RouterWithLoadRoutes)._allRequestData);
  
  // API Rate limiter (express-rate-limit + rate-limit-redis, works with node-redis v4)
  if (redis) {
    const limiterMiddleware = rateLimit({
      windowMs: parseInt(config.rateLimitExpiry || '3600000', 10),
      limit: parseInt(config.rateLimit || '1800', 10),
      standardHeaders: true,
      legacyHeaders: false,
      keyGenerator: (req: ExpressRequest) => {
        const r = req as ExpressRequest & { accountId?: string; appId?: string; developer?: string };
        const parts = [
          req.ip ?? '',
          r.accountId ?? '',
          r.appId ?? '',
          r.developer ?? ''
        ];
        return parts.join(':');
      },
      handler: (req: ExpressRequest, res: ExpressResponse, _next: ExpressNext, options: { message: string; statusCode: number }) => {
        if (isFineractPath(req.originalUrl)) {
          const error = tooManyRequests();
          res.status(error.status).json(error.body);
          return;
        }
        res.status(options.statusCode).json({ message: options.message || 'Rate limit exceeded' });
      },
      store: new RedisStore({
        sendCommand: (...args: string[]) => redis.sendCommand(args) as Promise<boolean | number | string | (boolean | number | string)[]>
      })
    });
    router.use((req: ExpressRequest, res: ExpressResponse, next: ExpressNext) => {
      let nextCalled = false;
      const safeNext = (err?: unknown) => {
        if (nextCalled) return;
        nextCalled = true;
        next(err);
      };
      const timeoutId = setTimeout(() => {
        log.warn('Rate limiter did not respond in time; allowing request');
        safeNext();
      }, REDIS_MIDDLEWARE_TIMEOUT_MS);
      limiterMiddleware(req, res, (err: unknown) => {
        clearTimeout(timeoutId);
        safeNext(err);
      });
    });
  } else {
    log.warn('Rate limiting disabled - Redis not available');
  }
  
  // G10: financial routes always say no-store, whatever NO_CACHE is set to.
  router.use(FINERACT_BASE_PATH, nocache());

  // The Fineract API (ADR-012, S5). Its router ends in a Fineract 404, so nothing below sees these
  // paths; the path-scoped error handler gives earlier failures (bad JSON, oversize bodies) its shape.
  router.use(FINERACT_BASE_PATH, createFineractRouter());
  router.use(FINERACT_BASE_PATH, fineractErrorHandler);

  // no client side caching
  if (config.noFrontendCaching === 'yes') {
    router.use(nocache());
  } else {
    router.use((router as RouterWithLoadRoutes)._APICache);
  }
  
  router.get('/', (_req: ExpressRequest, res: ExpressResponse) => {
    res.ok?.({ name: me.name, version: me.version });
  });
  
  // Let's Encrypt Setup
  router.get(config.letsencryptSSLVerificationURL, (_req: ExpressRequest, res: ExpressResponse) => {
    res.send(config.letsencryptSSLVerificationBody);
  });
  
  // Health check routes (publicly available)
  router.use('/health', health);

  // MCP configuration routes (publicly available)
  router.use('/mcp', mcp);

  // Publicly available routes here, IE. routes that should work with out requiring userid, appid and developer.
  router.use('/', initialize);

  // Should automatically load routes
  // Other routes here
  const normalizedPath = path.join(__dirname, './');
  const routeFiles = fs.readdirSync(normalizedPath).filter((file) => {
    // Only load route files, exclude declaration and map files (e.g. .d.ts, .d.js)
    return (file.endsWith('.ts') || file.endsWith('.js')) && !file.endsWith('.d.ts') && !file.endsWith('.d.js');
  });

  // Wait for all dynamic routes to load before attaching 404 handler
  await (router as RouterWithLoadRoutes)._loadRoutes(routeFiles);

  router.use((_req: ExpressRequest, res: ExpressResponse, _next: ExpressNext) => {
    res.notFound?.();
  });
  
  router.use(errorHandler);

  return router;
}

export default createRouter();
