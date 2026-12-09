/**
 * Transaction limits (FR-PLT-11, RT-10): per role, permission and currency, a maximum per command and
 * per day.
 *
 * - A principal is limited only when at least one of its roles has a limit row for the permission and
 *   currency. With several such roles the most generous applies: the highest maximum, or none when one
 *   of them leaves that kind unlimited (a null column).
 * - The daily total is the actor's successful commands under the permission in that currency since
 *   midnight in the tenant's timezone. [A] Until the business date lands (S10) "day" is the calendar day.
 * - Checks run in the command's transaction under an advisory lock per actor, permission and currency,
 *   so two concurrent commands cannot both fit under the same remaining allowance.
 * - Over a limit the command is refused (Fineract 403 domain rule `error.msg.transaction.limit.exceeded`);
 *   routing it to maker-checker instead arrives with maker-checker (P1).
 */

import { Money } from '../money/index.js';
import type { Principal } from '../iam/principal.js';
import { grantsOf } from '../iam/permissions.js';
import type { TxHandle } from '../tx/index.js';
import { TransactionLimitExceededError } from './errors.js';

async function roleIdsOf(principal: Principal, tenantKey: string): Promise<number[]> {
  if (principal.roles) return principal.roles.map((r) => r.id);
  if (principal.actorType === 'PLATFORM') return [];
  return (await grantsOf(tenantKey, principal.actorType, principal.actorId)).roles.map((r) => r.id);
}

export async function checkTransactionLimits(
  tx: TxHandle,
  tenantKey: string,
  principal: Principal,
  permission: string,
  amount: Money,
  /** The tenant's IANA timezone, read before the transaction (the registry lives on the platform schema). */
  timezone: string
): Promise<void> {
  const roleIds = await roleIdsOf(principal, tenantKey);
  if (roleIds.length === 0) return;
  const currency = amount.currency.code;
  const [limits] = await tx.query<{ n: number; per_txn: string | null; per_day: string | null }>(
    `SELECT count(*)::int AS n,
            CASE WHEN bool_or(per_txn_max IS NULL) THEN NULL ELSE max(per_txn_max) END::text AS per_txn,
            CASE WHEN bool_or(per_day_max IS NULL) THEN NULL ELSE max(per_day_max) END::text AS per_day
       FROM transaction_limit
      WHERE role_id = ANY($1::bigint[]) AND permission_code = $2 AND currency = $3`,
    [roleIds.map(String), permission, currency]
  );
  if (!limits || limits.n === 0) return;
  const value = amount.abs();

  if (limits.per_txn !== null) {
    const max = Money.of(limits.per_txn, amount.currency);
    if (value.isGreaterThan(max)) throw new TransactionLimitExceededError('PER_TRANSACTION', permission, max);
  }

  if (limits.per_day !== null) {
    const max = Money.of(limits.per_day, amount.currency);
    await tx.advisoryLock(['limit', tenantKey, principal.actorType, principal.actorId, permission, currency].join('\u001f'));
    const [used] = await tx.query<{ total: string }>(
      `SELECT coalesce(sum(abs(amount)), 0)::text AS total
         FROM command_log
        WHERE actor_type = $1 AND actor_id = $2 AND permission_code = $3 AND currency = $4
          AND status = 'SUCCEEDED' AND amount IS NOT NULL
          AND finished_at >= (date_trunc('day', now() AT TIME ZONE $5) AT TIME ZONE $5)`,
      [principal.actorType, principal.actorId, permission, currency, timezone]
    );
    if (Money.of(used.total, amount.currency).plus(value).isGreaterThan(max)) {
      throw new TransactionLimitExceededError('PER_DAY', permission, max);
    }
  }
}
