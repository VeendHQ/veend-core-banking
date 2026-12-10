/**
 * Maker-checker (FR-PLT-06, BR-PLT-03, BR-PLT-04; db/migrations/tenant/0006_maker_checker.sql).
 *
 * - **Policy.** A permission is held for a checker when `maker_checker_config` enables it (Fineract's
 *   `PUT /permissions`). With a threshold, amounts up to it in its currency run at once; larger amounts,
 *   amounts in another currency and commands without an amount are held. A command over a transaction
 *   limit (FR-PLT-11) is held instead of refused when its permission has maker-checker enabled.
 * - **Holding.** The command bus validates the request, writes a PENDING_APPROVAL `command_log` row and a
 *   `maker_checker_request`, and answers 200 with `commandId` (the audit id), as Fineract does.
 * - **Deciding.** A checker holds `<PERMISSION>_CHECKER` or `CHECKER_SUPER_USER` (ALL_FUNCTIONS counts)
 *   and is never the maker. Approval validates the stored request again and runs it against current
 *   state as the maker (the bus, `CommandBus.approve`); rejection, withdrawal by the maker and expiry
 *   after the tenant's TTL (`config.makerCheckerTtlHours`, default 72) are recorded here. Each decision
 *   is a new `command_log` row pointing at the held one, and an outbox event tells the maker.
 * - Platform principals (the business-date clock, a platform administrator's override) are not held:
 *   they act outside a tenant's four-eyes rules, and the command log records who they were. Nor are
 *   principals granted CHECKER_SUPER_USER explicitly (Fineract's `isCheckerSuperUser`; security-tenancy
 *   §3: given to service clients only for automated commands). ALL_FUNCTIONS alone does not exempt.
 */

import { hasPermission } from '../iam/permissions.js';
import type { ActorType, Principal } from '../iam/principal.js';
import { Money } from '../money/index.js';
import { addOutboxEvents, type OutboxEventInput } from '../outbox/events.js';
import { withTenantTx, type TxHandle } from '../tx/index.js';
import { appendCommandLog } from '../commands/audit.js';
import { canonicalJson } from '../commands/canonical.js';
import { CommandNotPermittedError, DomainRuleError, MakerCheckerEntryNotFoundError } from '../commands/errors.js';

export const DEFAULT_TTL_HOURS = 72;
export const CHECKER_SUPER_USER = 'CHECKER_SUPER_USER';
export const CHECKER_SUFFIX = '_CHECKER';
/** The actor recorded on EXPIRED rows. */
export const EXPIRY_ACTOR_ID = 'system:maker-checker-expiry';

/** Domain-rule codes (403). [A version] Fineract's exact codes for these refusals are not verified (D12). */
export const NOT_AWAITING_APPROVAL = 'error.msg.command.id.not.awaiting.approval';
export const SAME_MAKER_CHECKER = 'error.msg.maker.checker.same.user';
export const ENTRY_EXPIRED = 'error.msg.command.id.expired';

export type RequestStatus = 'PENDING' | 'APPROVED' | 'FAILED' | 'REJECTED' | 'DELETED' | 'EXPIRED';

export interface MakerCheckerPolicy {
  enabled: boolean;
  /** Amounts up to this run without a checker. */
  threshold?: Money;
}

export interface MakerCheckerRequest {
  /** The PENDING_APPROVAL `command_log` id: Fineract's `auditId`. */
  commandId: number;
  type: string;
  permission: string;
  /** The request as the maker sent it. */
  input: unknown;
  makerType: 'USER' | 'SERVICE';
  makerId: string;
  status: RequestStatus;
  submittedAt: Date;
  expiresAt: Date;
  checkerType?: ActorType;
  checkerId?: string;
  decidedAt?: Date;
  outcomeCommandId?: number;
}

// ---------------------------------------------------------------------------------------------- policy

export async function readPolicy(tx: TxHandle, permission: string): Promise<MakerCheckerPolicy> {
  const [row] = await tx.query<{ enabled: boolean; threshold_amount: string | null; threshold_currency: string | null }>(
    'SELECT enabled, threshold_amount::text AS threshold_amount, threshold_currency FROM maker_checker_config WHERE permission_code = $1',
    [permission]
  );
  if (!row?.enabled) return { enabled: false };
  if (row.threshold_amount === null || row.threshold_currency === null) return { enabled: true };
  return { enabled: true, threshold: Money.fromDb(row.threshold_amount, row.threshold_currency) };
}

/** True when a command with this amount must wait for a checker under the policy. */
export function needsApproval(policy: MakerCheckerPolicy, amount?: Money): boolean {
  if (!policy.enabled) return false;
  if (!policy.threshold) return true;
  if (!amount || amount.currency.code !== policy.threshold.currency.code) return true;
  return amount.abs().isGreaterThan(policy.threshold);
}

/** True when the principal may approve or reject commands held under this permission (BR-PLT-03). */
export function canCheck(principal: Principal, permission: string): boolean {
  if (principal.tenantKey === null) return false;
  return hasPermission(principal.permissions, permission + CHECKER_SUFFIX) || hasPermission(principal.permissions, CHECKER_SUPER_USER);
}

export function isMaker(principal: Principal, request: MakerCheckerRequest): boolean {
  return principal.actorType === request.makerType && principal.actorId === request.makerId;
}

/** The tenant's TTL for held commands (BR-PLT-04): `config.makerCheckerTtlHours`, default 72. */
export function ttlHours(tenantConfig: Readonly<Record<string, unknown>>): number {
  const value = tenantConfig.makerCheckerTtlHours;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULT_TTL_HOURS;
}

export function notAwaitingApproval(auditId: number): DomainRuleError {
  return new DomainRuleError(NOT_AWAITING_APPROVAL, `Audit with identifier ${auditId} is not awaiting approval.`, auditId);
}

export function sameMakerChecker(auditId: number): DomainRuleError {
  return new DomainRuleError(SAME_MAKER_CHECKER, 'The maker of a command cannot also be its checker.', auditId);
}

export function entryExpired(auditId: number): DomainRuleError {
  return new DomainRuleError(ENTRY_EXPIRED, `Audit with identifier ${auditId} expired before it was checked.`, auditId);
}

// ---------------------------------------------------------------------------------------------- rows

const COLUMNS = `command_id, type, permission_code, input, maker_type, maker_id, status, submitted_at, expires_at,
                 checker_type, checker_id, decided_at, outcome_command_id`;

interface RequestRow {
  command_id: string;
  type: string;
  permission_code: string;
  input: unknown;
  maker_type: 'USER' | 'SERVICE';
  maker_id: string;
  status: RequestStatus;
  submitted_at: Date;
  expires_at: Date;
  checker_type: ActorType | null;
  checker_id: string | null;
  decided_at: Date | null;
  outcome_command_id: string | null;
}

function fromRow(row: RequestRow): MakerCheckerRequest {
  return {
    commandId: Number(row.command_id),
    type: row.type,
    permission: row.permission_code,
    input: row.input,
    makerType: row.maker_type,
    makerId: row.maker_id,
    status: row.status,
    submittedAt: row.submitted_at,
    expiresAt: row.expires_at,
    ...(row.checker_type ? { checkerType: row.checker_type } : {}),
    ...(row.checker_id ? { checkerId: row.checker_id } : {}),
    ...(row.decided_at ? { decidedAt: row.decided_at } : {}),
    ...(row.outcome_command_id ? { outcomeCommandId: Number(row.outcome_command_id) } : {})
  };
}

export interface NewRequest {
  commandId: number;
  type: string;
  permission: string;
  input: unknown;
  makerType: 'USER' | 'SERVICE';
  makerId: string;
  submittedAt: Date;
  expiresAt: Date;
}

export async function insertRequest(tx: TxHandle, request: NewRequest): Promise<void> {
  await tx.execute(
    `INSERT INTO maker_checker_request (command_id, type, permission_code, input, maker_type, maker_id, status, submitted_at, expires_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'PENDING', $7, $8)`,
    [request.commandId, request.type, request.permission, canonicalJson(request.input), request.makerType, request.makerId, request.submittedAt, request.expiresAt]
  );
}

export async function findRequest(tx: TxHandle, auditId: number, options: { lock?: boolean } = {}): Promise<MakerCheckerRequest | undefined> {
  const [row] = await tx.query<RequestRow>(`SELECT ${COLUMNS} FROM maker_checker_request WHERE command_id = $1${options.lock ? ' FOR UPDATE' : ''}`, [auditId]);
  return row ? fromRow(row) : undefined;
}

/** Lock a request for a decision; refuses one that is no longer pending. */
export async function lockPending(tx: TxHandle, auditId: number): Promise<MakerCheckerRequest> {
  const request = await findRequest(tx, auditId, { lock: true });
  if (!request) throw new MakerCheckerEntryNotFoundError(auditId);
  if (request.status !== 'PENDING') throw notAwaitingApproval(auditId);
  return request;
}

export interface Decision {
  status: Exclude<RequestStatus, 'PENDING'>;
  checker?: Pick<Principal, 'actorType' | 'actorId'>;
  decidedAt: Date;
  outcomeCommandId: number;
}

export async function decideRequest(tx: TxHandle, auditId: number, decision: Decision): Promise<void> {
  await tx.execute(
    `UPDATE maker_checker_request
        SET status = $2, checker_type = $3, checker_id = $4, decided_at = $5, outcome_command_id = $6
      WHERE command_id = $1 AND status = 'PENDING'`,
    [auditId, decision.status, decision.checker?.actorType ?? null, decision.checker?.actorId ?? null, decision.decidedAt, decision.outcomeCommandId]
  );
}

/** The event that tells the maker (and anyone listening) what became of a held command. */
export function makerCheckerEvent(
  kind: 'held' | 'approved' | 'failed' | 'rejected' | 'deleted' | 'expired',
  request: Pick<MakerCheckerRequest, 'commandId' | 'type' | 'permission' | 'makerType' | 'makerId'>,
  extra: { checkerId?: string; outcomeCommandId?: number } = {}
): OutboxEventInput {
  return {
    type: `makerchecker.${kind}`,
    aggregate: { type: 'makerchecker', id: request.commandId },
    data: {
      auditId: request.commandId,
      commandType: request.type,
      permission: request.permission,
      makerType: request.makerType,
      makerId: request.makerId,
      ...(extra.checkerId ? { checkerId: extra.checkerId } : {}),
      ...(extra.outcomeCommandId ? { outcomeCommandId: extra.outcomeCommandId } : {})
    }
  };
}

// ---------------------------------------------------------------------------------------------- decisions

/**
 * Load a held command a principal is about to approve or reject, checking BR-PLT-03 and BR-PLT-04. An
 * overdue one is marked EXPIRED (committed) before the refusal.
 */
export async function loadCheckable(tenantKey: string, auditId: number, checker: Principal, now: Date): Promise<MakerCheckerRequest> {
  const request = await withTenantTx(tenantKey, (tx) => findRequest(tx, auditId));
  if (!request) throw new MakerCheckerEntryNotFoundError(auditId);
  if (!canCheck(checker, request.permission)) throw new CommandNotPermittedError(request.permission + CHECKER_SUFFIX);
  if (request.status !== 'PENDING') throw notAwaitingApproval(auditId);
  if (isMaker(checker, request)) throw sameMakerChecker(auditId);
  if (request.expiresAt <= now) {
    await expireRequests(tenantKey, now, { only: auditId });
    throw entryExpired(auditId);
  }
  return request;
}

async function recordClosure(
  tx: TxHandle,
  request: MakerCheckerRequest,
  closure: { status: 'REJECTED' | 'DELETED' | 'EXPIRED'; actor: Pick<Principal, 'actorType' | 'actorId'>; at: Date; code: string; message: string }
): Promise<number> {
  const logStatus = closure.status === 'EXPIRED' ? 'EXPIRED' : 'REJECTED';
  const isChecker = closure.status === 'REJECTED';
  const { id } = await appendCommandLog(tx, {
    type: request.type,
    permission: request.permission,
    actorType: closure.actor.actorType,
    actorId: closure.actor.actorId,
    status: logStatus,
    payload: request.input,
    submittedAt: closure.at,
    makerId: request.makerId,
    ...(isChecker ? { checkerId: closure.actor.actorId } : {}),
    heldCommandId: request.commandId,
    error: { name: 'MakerChecker', code: closure.code, message: closure.message }
  });
  await decideRequest(tx, request.commandId, {
    status: closure.status,
    ...(closure.status === 'EXPIRED' ? {} : { checker: closure.actor }),
    decidedAt: closure.at,
    outcomeCommandId: id
  });
  const kind = closure.status === 'REJECTED' ? 'rejected' : closure.status === 'DELETED' ? 'deleted' : 'expired';
  await addOutboxEvents(tx, [makerCheckerEvent(kind, request, { ...(isChecker ? { checkerId: closure.actor.actorId } : {}), outcomeCommandId: id })], {
    commandId: id
  });
  return id;
}

/** Reject a held command (Fineract `DELETE /makercheckers/{auditId}?command=reject`). Returns the audit id. */
export async function rejectRequest(tenantKey: string, auditId: number, checker: Principal, now: Date): Promise<number> {
  await loadCheckable(tenantKey, auditId, checker, now);
  await withTenantTx(tenantKey, async (tx) => {
    const request = await lockPending(tx, auditId);
    await recordClosure(tx, request, {
      status: 'REJECTED',
      actor: checker,
      at: now,
      code: 'error.msg.makerchecker.rejected',
      message: 'Rejected by the checker.'
    });
  });
  return auditId;
}

/**
 * Withdraw a held command (Fineract `DELETE /makercheckers/{auditId}`): its maker, or anyone who could
 * check it. The `command_log` keeps it (append-only) as a REJECTED row with the code
 * `error.msg.makerchecker.deleted`. Returns the audit id.
 */
export async function deleteRequest(tenantKey: string, auditId: number, principal: Principal, now: Date): Promise<number> {
  const request = await withTenantTx(tenantKey, (tx) => findRequest(tx, auditId));
  if (!request) throw new MakerCheckerEntryNotFoundError(auditId);
  if (!isMaker(principal, request) && !canCheck(principal, request.permission)) {
    throw new CommandNotPermittedError(request.permission + CHECKER_SUFFIX);
  }
  if (request.status !== 'PENDING') throw notAwaitingApproval(auditId);
  if (request.expiresAt <= now) {
    await expireRequests(tenantKey, now, { only: auditId });
    throw entryExpired(auditId);
  }
  await withTenantTx(tenantKey, async (tx) => {
    const locked = await lockPending(tx, auditId);
    await recordClosure(tx, locked, {
      status: 'DELETED',
      actor: principal,
      at: now,
      code: 'error.msg.makerchecker.deleted',
      message: isMaker(principal, locked) ? 'Withdrawn by the maker.' : 'Deleted by a checker.'
    });
  });
  return auditId;
}

/**
 * Expire held commands past their TTL (BR-PLT-04): each becomes EXPIRED with an EXPIRED `command_log`
 * row. Rows another transaction is deciding are skipped. Returns how many expired.
 */
export async function expireRequests(tenantKey: string, now: Date, options: { only?: number; limit?: number } = {}): Promise<number> {
  return withTenantTx(tenantKey, async (tx) => {
    const rows = await tx.query<RequestRow>(
      `SELECT ${COLUMNS} FROM maker_checker_request
        WHERE status = 'PENDING' AND expires_at <= $1 ${options.only === undefined ? '' : 'AND command_id = $3'}
        ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED`,
      options.only === undefined ? [now, options.limit ?? 100] : [now, 1, options.only]
    );
    for (const row of rows) {
      await recordClosure(tx, fromRow(row), {
        status: 'EXPIRED',
        actor: { actorType: 'PLATFORM', actorId: EXPIRY_ACTOR_ID },
        at: now,
        code: ENTRY_EXPIRED,
        message: 'Not checked before it expired.'
      });
    }
    return rows.length;
  });
}

// ---------------------------------------------------------------------------------------------- inbox

export interface InboxFilter {
  actionName?: string;
  entityName?: string;
  makerId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

export interface InboxEntry extends MakerCheckerRequest {
  /** The permission's action and entity, e.g. UPDATE and BUSINESS_DATE (Fineract's actionName and entityName). */
  actionName: string;
  entityName: string;
}

/**
 * The checker's inbox (Fineract `GET /makercheckers`): pending, unexpired commands the principal may
 * check, oldest first. As in Fineract, CHECKER_SUPER_USER and ALL_FUNCTIONS see every one.
 */
export async function listCheckable(tx: TxHandle, checker: Principal, now: Date, filter: InboxFilter = {}): Promise<InboxEntry[]> {
  const all = hasPermission(checker.permissions, CHECKER_SUPER_USER);
  const rows = await tx.query<RequestRow & { action: string | null; entity: string | null }>(
    `SELECT ${COLUMNS.replace(/(\w+)/g, 'r.$1')}, p.action, p.entity
       FROM maker_checker_request r
       LEFT JOIN permission p ON p.code = r.permission_code
      WHERE r.status = 'PENDING' AND r.expires_at > $1
        AND ($2 OR (r.permission_code || '${CHECKER_SUFFIX}') = ANY($3::text[]))
        AND ($4::text IS NULL OR p.action = $4)
        AND ($5::text IS NULL OR p.entity = $5)
        AND ($6::text IS NULL OR r.maker_id = $6)
        AND ($7::timestamptz IS NULL OR r.submitted_at >= $7)
        AND ($8::timestamptz IS NULL OR r.submitted_at <= $8)
      ORDER BY r.command_id
      LIMIT $9`,
    [
      now,
      all,
      [...checker.permissions],
      filter.actionName ?? null,
      filter.entityName ?? null,
      filter.makerId ?? null,
      filter.from ?? null,
      filter.to ?? null,
      filter.limit ?? 500
    ]
  );
  return rows.map((row) => {
    const [action, ...entity] = row.type.split('_');
    return { ...fromRow(row), actionName: row.action ?? action, entityName: row.entity ?? entity.join('_') };
  });
}
