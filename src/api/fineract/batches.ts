/**
 * `POST /batches` (Fineract [V] `BatchApiResource`; 05-modules/loan-lifecycle.md FR-LN-07, composite
 * booking): several API requests in one call, chained by references.
 *
 *   POST /batches[?enclosingTransaction=true]
 *   [ { "requestId": 1, "method": "POST", "relativeUrl": "loans", "body": "{...}" },
 *     { "requestId": 2, "reference": 1, "method": "POST", "relativeUrl": "loans/$.loanId?command=approve", "body": "{...}" },
 *     { "requestId": 3, "reference": 2, "method": "POST", "relativeUrl": "loans/$.loanId?command=disburse", "body": "{...}" } ]
 *
 * Each item answers `{ requestId, statusCode, headers, body }`, `body` being the JSON text the request
 * would have answered on its own.
 *
 * - An item is served by the same route as a single call, with its access rule, input checks, errors and
 *   `Idempotency-Key` (an item header). Items run in array order; `reference` names an earlier item.
 * - References: in a child's `relativeUrl` and in its body's string values, `$.field` (or `$.a.b`,
 *   `$.list[0].id`) is replaced by that field of the referenced item's response.
 * - `enclosingTransaction=true`: every command joins one transaction (CommandBus.enclose). The first item
 *   that fails rolls all of them back, and the answer is that item's response alone [A version: Fineract
 *   1.9's behaviour; earlier releases list every response]. GET items are refused there, because they
 *   would not see the batch's uncommitted changes [Extension].
 * - Without it, items run one by one, each in its own transaction; an item whose referenced item failed
 *   is not run and answers 409 `error.msg.batch.parent.request.failed` [A version].
 * - At most 500 items. The batch itself answers 200 once its items are well formed; a malformed batch is
 *   one 400 with every problem.
 * - An enclosing batch holds a database connection while its items' reads take others, so a process runs
 *   at most half its pool's worth at once; beyond that it answers 503 at once, to be retried [Extension].
 */

import type { Request, Response } from 'express';
import config from '../../config/index.js';
import { commandBus } from '../../platform/commands/bus.js';
import { outsideTx } from '../../platform/tx/index.js';
import { guard, type RouteSpec } from './access.js';
import { toFineractError } from './error-handler.js';
import { batchParentFailed, notFound, parameterError, serviceUnavailable, unAuthenticated, validationErrors, type ApiParameterError } from './errors.js';
import { queryFlag } from './inputs.js';
import type { FineractResource } from './resources.js';

export const MAX_BATCH_ITEMS = 500;

/** Enclosing batches a process runs at once: half the pool, so their item reads always find a connection. */
export const MAX_ENCLOSING_BATCHES = Math.max(1, Math.floor(config.database.poolMax / 2));
let enclosingInFlight = 0;

const METHODS = ['GET', 'POST', 'PUT', 'DELETE'] as const;
type Method = (typeof METHODS)[number];

export interface BatchRequest {
  requestId: number;
  method: Method;
  relativeUrl: string;
  reference?: number;
  headers?: Array<{ name: string; value: string }>;
  body?: string;
}

export interface BatchResponse {
  requestId: number;
  statusCode: number;
  headers: Array<{ name: string; value: string }>;
  body: string;
}

// ---------------------------------------------------------------------------------------------- reading the batch

function readBatch(raw: unknown): BatchRequest[] {
  const problems: ApiParameterError[] = [];
  const bad = (code: string, message: string, parameter: string) => problems.push(parameterError(`validation.msg.batch.${code}`, message, parameter));
  if (!Array.isArray(raw) || raw.length === 0) {
    throw validationErrors([parameterError('validation.msg.batch.requests.cannot.be.empty', 'The body must be a non-empty array of requests.', 'body')]);
  }
  if (raw.length > MAX_BATCH_ITEMS) {
    throw validationErrors([parameterError('validation.msg.batch.requests.too.many', `A batch takes at most ${MAX_BATCH_ITEMS} requests.`, 'body', MAX_BATCH_ITEMS)]);
  }
  const seen = new Set<number>();
  const out: BatchRequest[] = [];
  raw.forEach((item: unknown, i) => {
    const at = `[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      bad('request.invalid', `Request ${at} must be an object.`, at);
      return;
    }
    const r = item as Record<string, unknown>;
    const requestId = r.requestId;
    if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId) || requestId <= 0) bad('requestId.invalid', `Request ${at}: requestId must be a positive whole number.`, `${at}.requestId`);
    else if (seen.has(requestId)) bad('requestId.duplicate', `Request ${at}: requestId ${requestId} is used twice.`, `${at}.requestId`);
    const method = typeof r.method === 'string' ? r.method.toUpperCase() : undefined;
    if (!method || !(METHODS as readonly string[]).includes(method)) bad('method.invalid', `Request ${at}: method must be one of ${METHODS.join(', ')}.`, `${at}.method`);
    if (typeof r.relativeUrl !== 'string' || r.relativeUrl.trim() === '') bad('relativeUrl.cannot.be.blank', `Request ${at}: relativeUrl is mandatory.`, `${at}.relativeUrl`);
    const reference = r.reference;
    if (reference !== undefined && reference !== null && (typeof reference !== 'number' || !seen.has(reference))) {
      bad('reference.invalid', `Request ${at}: reference must be the requestId of an earlier request.`, `${at}.reference`);
    }
    let body: string | undefined;
    if (typeof r.body === 'string') body = r.body;
    else if (r.body && typeof r.body === 'object') body = JSON.stringify(r.body); // [Extension] an object is taken as its JSON text
    else if (r.body !== undefined && r.body !== null) bad('body.invalid', `Request ${at}: body must be a JSON string.`, `${at}.body`);
    const headers = r.headers;
    if (headers !== undefined && headers !== null) {
      const ok = Array.isArray(headers) && headers.every((h) => h && typeof h === 'object' && typeof (h as { name?: unknown }).name === 'string' && typeof (h as { value?: unknown }).value === 'string');
      if (!ok) bad('headers.invalid', `Request ${at}: headers must be a list of {name, value}.`, `${at}.headers`);
    }
    if (typeof requestId === 'number') seen.add(requestId);
    out.push({
      requestId: requestId as number,
      method: method as Method,
      relativeUrl: String(r.relativeUrl ?? ''),
      ...(typeof reference === 'number' ? { reference } : {}),
      ...(Array.isArray(headers) ? { headers: headers as BatchRequest['headers'] } : {}),
      ...(body !== undefined ? { body } : {})
    });
  });
  if (problems.length) throw validationErrors(problems);
  return out;
}

// ---------------------------------------------------------------------------------------------- references

class ReferenceError extends Error {}

const TOKEN = /\$\.[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d+\])*/g;

function lookup(root: unknown, token: string): unknown {
  let value: unknown = root;
  for (const part of token.slice(2).match(/[A-Za-z_][A-Za-z0-9_]*|\[\d+\]/g) ?? []) {
    if (value === null || typeof value !== 'object') return undefined;
    value = part.startsWith('[') ? (value as unknown[])[Number(part.slice(1, -1))] : (value as Record<string, unknown>)[part];
  }
  return value;
}

function resolveText(text: string, parent: unknown): string {
  return text.replace(TOKEN, (token) => {
    const value = lookup(parent, token);
    if (value === undefined || value === null || typeof value === 'object') throw new ReferenceError(token);
    return encodeURIComponent(String(value));
  });
}

function resolveValue(value: unknown, parent: unknown): unknown {
  if (typeof value === 'string' && /^\$\.\S+$/.test(value)) {
    const resolved = lookup(parent, value);
    if (resolved === undefined) throw new ReferenceError(value);
    return resolved;
  }
  if (Array.isArray(value)) return value.map((v) => resolveValue(v, parent));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveValue(v, parent)]));
  return value;
}

// ---------------------------------------------------------------------------------------------- routing an item

interface Target {
  spec: RouteSpec;
  params: Record<string, string>;
}

function matchPath(pattern: string, path: string): Record<string, string> | undefined {
  const want = pattern.split('/').filter(Boolean);
  const got = path.split('/').filter(Boolean);
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    if (want[i]!.startsWith(':')) params[want[i]!.slice(1)] = decodeURIComponent(got[i]!);
    else if (want[i] !== got[i]) return undefined;
  }
  return params;
}

function findTarget(resources: readonly FineractResource[], method: Method, path: string): Target | undefined {
  const clean = `/${path.replace(/^\/+/, '')}`;
  for (const resource of resources) {
    if ((resource.scope ?? 'tenant') !== 'tenant' || !resource.routes || resource.path === '/batches') continue;
    if (clean !== resource.path && !clean.startsWith(`${resource.path}/`)) continue;
    const rest = clean.slice(resource.path.length) || '/';
    for (const spec of resource.routes) {
      if (spec.method !== method.toLowerCase()) continue;
      const params = matchPath(spec.path, rest);
      if (params) return { spec, params };
    }
  }
  return undefined;
}

/** The parts of Express's request and response that route handlers use. */
function fakeExchange(parent: Request, item: BatchRequest, path: string, query: Record<string, string>, params: Record<string, string>, body: unknown) {
  const headers = Object.fromEntries((item.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]));
  const req = {
    method: item.method,
    url: item.relativeUrl,
    originalUrl: item.relativeUrl,
    path,
    params,
    query,
    body,
    headers,
    principal: parent.principal,
    tenant: parent.tenant,
    requestId: parent.requestId,
    get: (name: string) => headers[name.toLowerCase()],
    header: (name: string) => headers[name.toLowerCase()]
  } as unknown as Request;
  const captured = { status: 200, body: '', headers: new Map<string, string>([['Content-Type', 'application/json; charset=utf-8']]) };
  const res = {
    locals: {},
    status(code: number) {
      captured.status = code;
      return res;
    },
    type() {
      return res;
    },
    set(name: string, value: string) {
      captured.headers.set(name, value);
      return res;
    },
    json(value: unknown) {
      captured.body = JSON.stringify(value);
      return res;
    },
    send(value: unknown) {
      captured.body = typeof value === 'string' ? value : JSON.stringify(value);
      return res;
    }
  } as unknown as Response;
  return { req, res, captured };
}

function errorResponse(requestId: number, err: unknown): BatchResponse {
  const error = toFineractError(err);
  return { requestId, statusCode: error.status, headers: [{ name: 'Content-Type', value: 'application/json; charset=utf-8' }], body: JSON.stringify(error.body) };
}

/** Thrown out of an enclosing batch to roll it back, carrying the failed item's response. */
class BatchItemFailed extends Error {
  constructor(readonly response: BatchResponse) {
    super(`Batch request ${response.requestId} failed with ${response.statusCode}`);
  }
}

async function runItem(parent: Request, item: BatchRequest, parentBody: unknown, enclosing: boolean): Promise<BatchResponse> {
  try {
    let relativeUrl = item.relativeUrl;
    let body: unknown = {};
    try {
      if (item.reference !== undefined) relativeUrl = resolveText(relativeUrl, parentBody);
      if (item.body !== undefined && item.body.trim() !== '') {
        body = JSON.parse(item.body) as unknown;
        if (item.reference !== undefined) body = resolveValue(body, parentBody);
      }
    } catch (err) {
      if (err instanceof ReferenceError) {
        throw validationErrors([
          parameterError('validation.msg.batch.reference.unresolved', `Request ${item.requestId}: ${err.message} is not in the response of request ${item.reference}.`, 'reference', err.message)
        ]);
      }
      if (err instanceof SyntaxError) {
        throw validationErrors([parameterError('validation.msg.batch.body.invalid.json', `Request ${item.requestId}: the body is not valid JSON.`, 'body')]);
      }
      throw err;
    }
    const [path, search = ''] = relativeUrl.split('?', 2) as [string, string?];
    const query = Object.fromEntries(new URLSearchParams(search));
    const target = findTarget(parent.fineractResources ?? [], item.method, path);
    if (!target) throw notFound('error.msg.resource.not.found', `No resource is served at ${item.method} ${path}.`, path);
    if (enclosing && item.method === 'GET') {
      // [Extension] It would read committed data only, not the batch's own changes.
      throw validationErrors([
        parameterError('validation.msg.batch.get.not.supported.in.enclosing.transaction', 'GET requests are not served in an enclosing transaction.', 'method', item.method)
      ]);
    }
    const { req, res, captured } = fakeExchange(parent, item, path, query, target.params, body);
    await new Promise<void>((resolve, reject) => guard(target.spec.access)(req, res, (err?: unknown) => (err ? reject(err) : resolve())));
    // Inputs are prepared outside the enclosing transaction; the command itself joins it (CommandBus.enclose).
    await outsideTx(() => target.spec.handler(req, res));
    return {
      requestId: item.requestId,
      statusCode: captured.status,
      headers: [...captured.headers].map(([name, value]) => ({ name, value })),
      body: captured.body
    };
  } catch (err) {
    return errorResponse(item.requestId, err);
  }
}

async function runBatch(req: Request, items: readonly BatchRequest[], enclosing: boolean): Promise<BatchResponse[]> {
  const responses = new Map<number, BatchResponse>();
  const out: BatchResponse[] = [];
  for (const item of items) {
    const parent = item.reference !== undefined ? responses.get(item.reference) : undefined;
    let response: BatchResponse;
    if (parent && parent.statusCode !== 200) {
      response = errorResponse(item.requestId, batchParentFailed(item.requestId, item.reference!));
    } else {
      response = await runItem(req, item, parent ? (JSON.parse(parent.body || 'null') as unknown) : undefined, enclosing);
    }
    if (enclosing && response.statusCode !== 200) throw new BatchItemFailed(response);
    responses.set(item.requestId, response);
    out.push(response);
  }
  return out;
}

export const BATCH_ROUTES: readonly RouteSpec[] = [
  {
    method: 'post',
    path: '/',
    // Each item is checked against its own route's access rule and its command's permission.
    access: 'authenticated',
    handler: async (req, res) => {
      const principal = req.principal;
      if (!principal?.tenantKey) throw unAuthenticated();
      const items = readBatch(req.body);
      if (!queryFlag(req, 'enclosingTransaction')) {
        res.json(await runBatch(req, items, false));
        return;
      }
      if (enclosingInFlight >= MAX_ENCLOSING_BATCHES) {
        res.set('Retry-After', '1');
        throw serviceUnavailable('error.msg.batch.too.many.enclosing', 'Too many transactional batches are running; please retry.');
      }
      enclosingInFlight += 1;
      try {
        res.json(await commandBus.enclose(principal.tenantKey, () => runBatch(req, items, true)));
      } catch (err) {
        if (err instanceof BatchItemFailed) res.json([err.response]);
        else throw err;
      } finally {
        enclosingInFlight -= 1;
      }
    }
  }
];
