/**
 * Idempotency (BR-PLT-02; api-design §2 "Idempotency"; platform-core §12).
 *
 * A record is `(client_id, key)` in the tenant schema, so the tenant is part of the key. It holds the
 * request hash and the response, and is written in the command's transaction, so it exists only if the
 * command committed: a failed command stores nothing and may be retried with the same key.
 *
 * - A replay with the same request hash returns the stored status and body (`x-served-from-cache`).
 * - The same key with a different request is refused (409).
 * - A duplicate that arrives while the first is still running waits for it (an advisory lock on the key,
 *   up to `waitMs`, default 5 s), then replays its response; if the first is still running it gets 425.
 * - Derived keys (Fineract-compat Basic callers on `required` commands) are valid for 24 hours: after
 *   that the same request runs again, as a new command.
 */

import type { Principal } from '../iam/principal.js';
import { canonicalHash } from './canonical.js';
import type { CommandDefinition } from './define.js';
import { IdempotencyKeyInvalidError, IdempotencyKeyRequiredError, IdempotencyKeyReusedError } from './errors.js';
import type { TxHandle } from '../tx/index.js';

export const DERIVED_KEY_PREFIX = 'derived:';
export const DERIVED_KEY_TTL_HOURS = 24;
const KEY = /^[\x21-\x7e]{1,200}$/;

export interface IdempotencyClaim {
  /** The key as stored: the caller's, or `derived:<sha256>`. */
  key: string;
  derived: boolean;
  /** What makes a replay the same request: the type and input for sent keys, the derived fields otherwise. */
  requestHash: string;
}

/** A stored response. `json` is the exact body text, so replays are byte-identical. */
export interface StoredResponse {
  status: number;
  json: string;
  commandId?: number;
}

/**
 * Which key, if any, protects this request. `input` is what the caller sent (before validation), so a
 * different body under the same key is refused even when both would validate to the same payload.
 */
export function claimFor(
  definition: CommandDefinition,
  principal: Principal,
  sentKey: string | undefined,
  input: unknown,
  payload: unknown
): IdempotencyClaim | undefined {
  if (sentKey !== undefined) {
    if (!KEY.test(sentKey) || sentKey.startsWith(DERIVED_KEY_PREFIX)) throw new IdempotencyKeyInvalidError();
    return { key: sentKey, derived: false, requestHash: canonicalHash({ type: definition.type, input }) };
  }
  if (definition.idempotency === 'optional') return undefined;
  if (principal.via !== 'BASIC') throw new IdempotencyKeyRequiredError();
  const hash = canonicalHash({ type: definition.type, fields: definition.deriveKey ? definition.deriveKey(payload) : payload });
  return { key: `${DERIVED_KEY_PREFIX}${hash}`, derived: true, requestHash: hash };
}

/** Advisory locks are database-wide, so the key names the tenant too. PostgreSQL text cannot hold NUL. */
function lockKey(tenantKey: string | undefined, clientId: string, key: string): string {
  return ['idempotency', tenantKey ?? '', clientId, key].join('\u001f');
}

/**
 * Take the key's advisory lock (waiting up to `waitMs` for a running duplicate to finish) and look the
 * key up. Returns the stored response to replay, or undefined when the command should run. Throws
 * `IdempotencyKeyReusedError` for a different request, and lets the lock timeout (a `TxConflictError`
 * with reason LOCK_TIMEOUT) through for the caller to turn into 425.
 */
export async function claimKey(
  tx: TxHandle,
  clientId: string,
  claim: IdempotencyClaim,
  waitMs: number,
  restoreLockTimeoutMs: number
): Promise<StoredResponse | undefined> {
  await tx.query("SELECT set_config('lock_timeout', $1, true)", [`${waitMs}ms`]);
  await tx.advisoryLock(lockKey(tx.tenantKey, clientId, claim.key));
  await tx.query("SELECT set_config('lock_timeout', $1, true)", [`${restoreLockTimeoutMs}ms`]);

  const [row] = await tx.query<{ request_hash: string; status_code: number; response: string; command_id: string | null; expired: boolean }>(
    `SELECT request_hash, status_code, response::text AS response, command_id,
            derived AND created_at < now() - make_interval(hours => $3) AS expired
       FROM idempotency_key WHERE client_id = $1 AND key = $2`,
    [clientId, claim.key, DERIVED_KEY_TTL_HOURS]
  );
  if (!row) return undefined;
  if (row.expired) {
    await tx.execute('DELETE FROM idempotency_key WHERE client_id = $1 AND key = $2', [clientId, claim.key]);
    return undefined;
  }
  if (row.request_hash !== claim.requestHash) throw new IdempotencyKeyReusedError();
  return { status: row.status_code, json: row.response, ...(row.command_id ? { commandId: Number(row.command_id) } : {}) };
}

/** Store the response under the key, in the command's transaction (so only if it commits). */
export async function storeResponse(tx: TxHandle, clientId: string, claim: IdempotencyClaim, response: StoredResponse): Promise<void> {
  await tx.execute(
    `INSERT INTO idempotency_key (client_id, key, derived, request_hash, status_code, response, command_id)
     VALUES ($1, $2, $3, $4, $5, $6::json, $7)`,
    [clientId, claim.key, claim.derived, claim.requestHash, response.status, response.json, response.commandId ?? null]
  );
}
