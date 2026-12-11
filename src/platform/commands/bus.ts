/**
 * The command bus (ADR-005; processing §1). Every state change goes through `execute`:
 *
 *   authorise → validate → idempotency key → transaction {
 *     idempotency lock and lookup (replay, 409, or wait then 425) →
 *     maker-checker and transaction limits (hold for a checker, or refuse) →
 *     handler (under its capability's DB role, S11) →
 *     command_log (SUCCEEDED, hash chain) → entity_audit → outbox events → stored response
 *   } → commit
 *
 * - Maker-checker (FR-PLT-06, src/platform/maker-checker/store.ts): a command whose permission needs a
 *   checker is validated, recorded as PENDING_APPROVAL and answered with its `commandId`; the handler
 *   does not run. `approve` runs it later, as the maker, against the state at that time.
 *
 * - One command is one transaction (R1). Any error rolls all of it back, the stored response included,
 *   so a retry with the same key runs again.
 * - A refused or failed command is still recorded: `command_log` gets a REJECTED (permission, limits)
 *   or FAILED (validation, handler) row in a transaction of its own. Replays, 409 key reuse and 425 are
 *   answers about an earlier request and add no row.
 * - Identical requests that reach this process while the first is running share its result in memory
 *   instead of each holding a database connection on the advisory lock; across processes the lock does
 *   the same job. Either way they wait up to `inFlightWaitMs` (5 s), then get 425.
 * - Authorisation comes before the idempotency lookup, so a caller whose permission was withdrawn gets
 *   403, not a replay.
 * - `enclose` (Fineract's `POST /batches?enclosingTransaction=true`, FR-LN-07): commands executed inside it
 *   join one tenant transaction, even when called from outside it, so they commit or roll back together.
 *   A refusal is recorded after the rollback, in its own transaction, as for a single command.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import config from '../../config/index.js';
import log from '../../services/logger/index.js';
import type { Principal } from '../iam/principal.js';
import { grantsOf, hasPermission } from '../iam/permissions.js';
import type { Money } from '../money/index.js';
import { readBusinessDate } from '../business-date/store.js';
import { findConfiguration, type Configuration } from '../configuration/store.js';
import { tenantDirectory } from '../tenancy/registry.js';
import {
  currentContext,
  currentTx,
  inTxContext,
  TxConflictError,
  TxTimeoutError,
  TxUsageError,
  withCapability,
  withTenantTx,
  type TenantContextValue,
  type TxHandle
} from '../tx/index.js';
import type { TenantRecord } from '../tenancy/registry.js';
import {
  CHECKER_SUPER_USER,
  decideRequest,
  insertRequest,
  loadCheckable,
  lockPending,
  makerCheckerEvent,
  needsApproval,
  readPolicy,
  ttlHours,
  type MakerCheckerRequest
} from '../maker-checker/store.js';
import { appendCommandLog, reserveCommandId, writeEntityAudit, type FinalStatus } from './audit.js';
import { commandRegistry, type CommandDefinition, type CommandRegistry, type EntityChange } from './define.js';
import {
  CommandInProgressError,
  CommandNotPermittedError,
  CommandValidationError,
  IdempotencyKeyReusedError,
  TransactionLimitExceededError,
  summariseError
} from './errors.js';
import { claimFor, claimKey, storeResponse, type IdempotencyClaim } from './idempotency.js';
import { checkTransactionLimits } from './limits.js';
import { addOutboxEvents, checkEvent, type OutboxEventInput } from '../outbox/events.js';
import { commandProcessingResult } from './result.js';
import { inlineCob } from '../cob/registry.js';

export const IN_FLIGHT_WAIT_MS = 5_000;

export interface CommandBusOptions {
  /** How long a duplicate waits for the first request with its key. Default 5 s (platform-core §12). */
  inFlightWaitMs?: number;
  /** The clock commands see (`ctx.submittedAt`); tests set it. */
  now?: () => Date;
}

export interface ExecuteOptions {
  principal: Principal;
  /** The `Idempotency-Key` header, if sent. */
  idempotencyKey?: string;
}

export interface CommandOutcome {
  /** HTTP status: 200, as Fineract answers writes. */
  status: number;
  /** The response body: a `CommandProcessingResult`. */
  body: unknown;
  /** The exact response text; a replay returns the same bytes. */
  json: string;
  /** True when this is a stored response to an earlier identical request. */
  servedFromCache: boolean;
  commandId?: number;
  /** True when the command is held for a checker (maker-checker) and has not run. */
  pending?: boolean;
}

interface Flight {
  requestHash: string;
  promise: Promise<CommandOutcome>;
}

interface Prepared {
  definition: CommandDefinition;
  principal: Principal & { tenantKey: string };
  input: unknown;
  payload?: unknown;
  amount?: Money;
  claim?: IdempotencyClaim;
  submittedAt: Date;
  /** Set when a checker approves a held command: it runs as the maker, without holding or limits. */
  approval?: { request: MakerCheckerRequest; checker: Principal; approvedAt: Date };
}

function replay(status: number, json: string, commandId?: number): CommandOutcome {
  return { status, body: JSON.parse(json) as unknown, json, servedFromCache: true, ...(commandId ? { commandId } : {}) };
}

function waitFor<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CommandInProgressError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** An open `enclose` scope: the tenant, its transaction's context, and refusals to record after it ends. */
interface Enclosure {
  tenantKey: string;
  context?: TenantContextValue;
  deferred: Array<() => Promise<void>>;
}

const enclosures = new AsyncLocalStorage<Enclosure>();

export class CommandBus {
  private readonly inFlight = new Map<string, Flight>();
  private readonly inFlightWaitMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly registry: CommandRegistry = commandRegistry,
    options: CommandBusOptions = {}
  ) {
    this.inFlightWaitMs = options.inFlightWaitMs ?? IN_FLIGHT_WAIT_MS;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Run `fn` with one tenant transaction that every command it executes joins. Anything thrown out of
   * `fn` rolls all of them back; refusals are then recorded in transactions of their own. Code in `fn`
   * that is not a command should run its reads outside the transaction (`outsideTx`), as the batch
   * executor does: they see committed data only.
   */
  async enclose<T>(tenantKey: string, fn: () => Promise<T>): Promise<T> {
    if (currentTx() || enclosures.getStore()) throw new TxUsageError('An enclosing transaction cannot open inside another transaction');
    const enclosure: Enclosure = { tenantKey, deferred: [] };
    try {
      return await enclosures.run(enclosure, () =>
        withTenantTx(tenantKey, async () => {
          enclosure.context = currentContext();
          return fn();
        })
      );
    } finally {
      enclosure.context = undefined;
      for (const record of enclosure.deferred) await record();
    }
  }

  async execute(type: string, input: unknown, options: ExecuteOptions): Promise<CommandOutcome> {
    const enclosure = enclosures.getStore();
    if (enclosure?.context) {
      if (options.principal.tenantKey !== enclosure.tenantKey) throw new TxUsageError('A command in an enclosing transaction must be for its tenant');
      // Called from outside the enclosing transaction (the batch prepares requests there): join it.
      if (!currentTx()) return inTxContext(enclosure.context, () => this.execute(type, input, options));
    } else if (currentTx()) {
      throw new TxUsageError('A command opens its own transaction; do not execute one inside another');
    }
    const definition = this.registry.get(type);
    const { principal } = options;
    if (principal.tenantKey === null) throw new CommandNotPermittedError(definition.permission);
    const prepared: Prepared = {
      definition,
      principal: principal as Principal & { tenantKey: string },
      input,
      submittedAt: this.now()
    };

    if (!hasPermission(principal.permissions, definition.permission)) {
      return this.refuse(prepared, 'REJECTED', new CommandNotPermittedError(definition.permission));
    }
    const parsed = definition.schema.safeParse(input);
    if (!parsed.success) {
      return this.refuse(prepared, 'FAILED', new CommandValidationError(definition.resource ?? 'request', parsed.error));
    }
    prepared.payload = parsed.data;
    try {
      prepared.amount = definition.amountOf?.(parsed.data);
      prepared.claim = claimFor(definition, principal, options.idempotencyKey, input, parsed.data);
    } catch (err) {
      return this.refuse(prepared, 'FAILED', err);
    }

    const { claim } = prepared;
    if (!claim) return this.run(prepared);
    const flightKey = [principal.tenantKey, principal.actorId, claim.key].join('\u001f');
    const flight = this.inFlight.get(flightKey);
    if (flight) {
      if (flight.requestHash !== claim.requestHash) throw new IdempotencyKeyReusedError();
      const outcome = await waitFor(flight.promise, this.inFlightWaitMs);
      return { ...outcome, servedFromCache: true };
    }
    const promise = this.run(prepared);
    this.inFlight.set(flightKey, { requestHash: claim.requestHash, promise });
    try {
      return await promise;
    } finally {
      this.inFlight.delete(flightKey);
    }
  }

  private async run(prepared: Prepared): Promise<CommandOutcome> {
    const { definition, principal, claim } = prepared;
    const tenantKey = principal.tenantKey;
    // Read before the transaction: the registry lives on the platform schema (cached, 10 s).
    const tenant = await tenantDirectory.get(tenantKey);
    if (!tenant) throw new Error(`Tenant ${tenantKey} is not in the registry`);
    const stage = { running: false };
    try {
      return await withTenantTx(tenantKey, async (tx) => {
        if (claim) {
          const stored = await claimKey(tx, principal.actorId, claim, this.inFlightWaitMs, config.database.lockTimeoutMs);
          if (stored) return replay(stored.status, stored.json, stored.commandId);
        }
        // A second checker deciding the same command waits here, then finds it decided.
        if (prepared.approval) await lockPending(tx, prepared.approval.request.commandId);
        stage.running = true;
        const businessDate = await readBusinessDate(tx);
        if (!prepared.approval && (await this.mustHold(tx, prepared, businessDate))) return this.hold(tx, prepared, tenant, businessDate);

        const commandId = await reserveCommandId(tx);
        const settings = new Map<string, Configuration>();
        for (const name of definition.settings ?? []) {
          const setting = await findConfiguration(tx, { name });
          if (setting) settings.set(name, setting);
        }
        const changes: EntityChange[] = [];
        const events: OutboxEventInput[] = [];
        const emit = (event: OutboxEventInput) => {
          checkEvent(event);
          events.push(event);
        };
        // Inline COB (FR-COB-05): a lagging item is closed first, under this command.
        const inline = definition.cob ? inlineCob() : undefined;
        const cobItem = inline ? definition.cob!.itemId(prepared.payload) : undefined;
        if (inline && cobItem !== undefined) {
          await inline({ tx, tenantKey, target: definition.cob!.target, itemId: cobItem, businessDate, commandId, principal, emit });
        }
        // The handler sees only its capability's schemas; the writes below run as the tenant role again.
        const scoped = <T>(fn: (tx: TxHandle) => Promise<T>): Promise<T> =>
          definition.capability ? withCapability(definition.capability, fn) : fn(tx);
        const output = await scoped(() => definition.handle({
          type: definition.type,
          tenantKey,
          principal,
          payload: prepared.payload,
          commandId,
          businessDate,
          submittedAt: prepared.submittedAt,
          tenant: { key: tenant.key, timezone: tenant.timezone, baseCurrency: tenant.baseCurrency },
          settings,
          tx,
          audit: (change) => {
            changes.push(change);
          },
          emit
        }));
        const { approval } = prepared;
        // An approval answers with the audit id, as Fineract's approve does.
        const body = commandProcessingResult({ ...(approval ? { commandId: approval.request.commandId } : {}), ...(output.result ?? {}) });
        const json = JSON.stringify(body);
        // Rows record the business date as it stands when they are written (a date change records the new one).
        const writtenOn = await readBusinessDate(tx);
        await appendCommandLog(tx, {
          ...this.logFields(prepared, 'SUCCEEDED'),
          id: commandId,
          businessDate: writtenOn,
          entity: output.entity,
          entityId: output.entityId,
          result: body
        });
        await writeEntityAudit(tx, commandId, changes);
        if (approval) {
          await decideRequest(tx, approval.request.commandId, {
            status: 'APPROVED',
            checker: approval.checker,
            decidedAt: approval.approvedAt,
            outcomeCommandId: commandId
          });
          events.push(makerCheckerEvent('approved', approval.request, { checkerId: approval.checker.actorId, outcomeCommandId: commandId }));
        }
        await addOutboxEvents(tx, events, { commandId, businessDate: writtenOn });
        if (claim) await storeResponse(tx, principal.actorId, claim, { status: 200, json, commandId });
        return { status: 200, body, json, servedFromCache: false, commandId };
      });
    } catch (err) {
      if (!stage.running) {
        if (claim && err instanceof TxConflictError && err.reason === 'LOCK_TIMEOUT') throw new CommandInProgressError();
        throw err;
      }
      return this.refuse(prepared, err instanceof TransactionLimitExceededError ? 'REJECTED' : 'FAILED', err);
    }
  }

  /**
   * Whether the command waits for a checker: its permission has maker-checker enabled and the amount is
   * over the threshold, the command's own rule says so (`requiresChecker`), or it is over a transaction limit (FR-PLT-11, held instead of refused when the
   * permission has maker-checker). Platform principals are never held, nor principals granted
   * CHECKER_SUPER_USER itself (Fineract's `isCheckerSuperUser`, security-tenancy §3; ALL_FUNCTIONS alone
   * does not count, so an administrator cannot skip four-eyes by accident).
   */
  private async mustHold(tx: TxHandle, prepared: Prepared, businessDate: string): Promise<boolean> {
    const { definition, principal, amount } = prepared;
    const exempt = principal.actorType === 'PLATFORM' || principal.permissions.includes(CHECKER_SUPER_USER);
    const policy = exempt ? { enabled: false } : await readPolicy(tx, definition.permission);
    if (needsApproval(policy, amount)) return true;
    if (!exempt && definition.requiresChecker && (await definition.requiresChecker(tx, prepared.payload, businessDate))) return true;
    if (!amount) return false;
    try {
      await checkTransactionLimits(tx, principal.tenantKey, principal, definition.permission, amount, businessDate);
      return false;
    } catch (err) {
      if (policy.enabled && err instanceof TransactionLimitExceededError) return true;
      throw err;
    }
  }

  /** Record a held command (PENDING_APPROVAL) and its inbox entry, and answer with its audit id. */
  private async hold(tx: TxHandle, prepared: Prepared, tenant: TenantRecord, businessDate: string): Promise<CommandOutcome> {
    const { definition, principal, claim } = prepared;
    if (principal.actorType === 'PLATFORM') throw new TxUsageError('Platform principals are never held for a checker');
    const commandId = await reserveCommandId(tx);
    await appendCommandLog(tx, { ...this.logFields(prepared, 'PENDING_APPROVAL'), id: commandId, businessDate });
    const request = {
      commandId,
      type: definition.type,
      permission: definition.permission,
      input: prepared.input ?? {},
      makerType: principal.actorType,
      makerId: principal.actorId,
      submittedAt: prepared.submittedAt,
      expiresAt: new Date(prepared.submittedAt.getTime() + ttlHours(tenant.config) * 3_600_000)
    };
    await insertRequest(tx, request);
    await addOutboxEvents(tx, [makerCheckerEvent('held', request)], { commandId, businessDate });
    const body = commandProcessingResult({ commandId });
    const json = JSON.stringify(body);
    if (claim) await storeResponse(tx, principal.actorId, claim, { status: 200, json, commandId });
    return { status: 200, body, json, servedFromCache: false, commandId, pending: true };
  }

  /**
   * Approve a held command (Fineract `POST /makercheckers/{auditId}?command=approve`; BR-PLT-03). The
   * checker needs `<PERMISSION>_CHECKER` or CHECKER_SUPER_USER and is not the maker. The request is
   * validated again and runs as the maker, with the maker's current permissions, against current state,
   * without maker-checker or transaction limits (the checker has approved it). If it fails, the held
   * command becomes FAILED with the reason and the error is thrown; a transient failure (lock or
   * statement timeout) leaves it pending, so it can be approved again.
   */
  async approve(auditId: number, checker: Principal): Promise<CommandOutcome> {
    if (currentTx()) throw new TxUsageError('A command opens its own transaction; do not approve one inside another');
    if (checker.tenantKey === null) throw new CommandNotPermittedError('CHECKER_SUPER_USER');
    const approvedAt = this.now();
    const request = await loadCheckable(checker.tenantKey, auditId, checker, approvedAt);
    const definition = this.registry.get(request.type);
    const grants = await grantsOf(checker.tenantKey, request.makerType, request.makerId);
    const maker: Principal & { tenantKey: string } = Object.freeze({
      tenantKey: checker.tenantKey,
      actorType: request.makerType,
      actorId: request.makerId,
      permissions: grants.permissions,
      roles: grants.roles
    });
    const prepared: Prepared = { definition, principal: maker, input: request.input, submittedAt: request.submittedAt, approval: { request, checker, approvedAt } };
    if (!hasPermission(maker.permissions, definition.permission)) {
      return this.refuse(prepared, 'FAILED', new CommandNotPermittedError(definition.permission));
    }
    const parsed = definition.schema.safeParse(request.input);
    if (!parsed.success) return this.refuse(prepared, 'FAILED', new CommandValidationError(definition.resource ?? 'request', parsed.error));
    prepared.payload = parsed.data;
    try {
      prepared.amount = definition.amountOf?.(parsed.data);
    } catch (err) {
      return this.refuse(prepared, 'FAILED', err);
    }
    return this.run(prepared);
  }

  private logFields(prepared: Prepared, status: FinalStatus) {
    const { definition, principal, approval } = prepared;
    return {
      ...(approval
        ? {
            makerId: principal.actorId,
            checkerId: approval.checker.actorId,
            approvedAt: approval.approvedAt,
            heldCommandId: approval.request.commandId
          }
        : {}),
      type: definition.type,
      permission: definition.permission,
      actorType: principal.actorType,
      actorId: principal.actorId,
      status,
      payload: prepared.payload ?? prepared.input ?? null,
      idempotencyKey: prepared.claim?.key,
      amount: prepared.amount ? { value: prepared.amount.toDb(), currency: prepared.amount.currency.code } : undefined,
      submittedAt: prepared.submittedAt
    };
  }

  /**
   * Record a refused or failed command in its own transaction, then throw the error. If the record
   * cannot be written the command still fails with its own error; the audit failure is logged.
   */
  private async refuse(prepared: Prepared, status: 'FAILED' | 'REJECTED', err: unknown): Promise<never> {
    const enclosure = enclosures.getStore();
    if (enclosure?.context) {
      // The enclosing transaction is about to roll back: record the refusal after it has.
      enclosure.deferred.push(() => this.record(prepared, status, err));
      throw err;
    }
    await this.record(prepared, status, err);
    throw err;
  }

  private async record(prepared: Prepared, status: 'FAILED' | 'REJECTED', err: unknown): Promise<void> {
    const { approval } = prepared;
    try {
      await withTenantTx(prepared.principal.tenantKey, async (tx) => {
        const { id } = await appendCommandLog(tx, { ...this.logFields(prepared, status), error: summariseError(err) });
        // A failed approval closes the held command, unless the failure was transient.
        if (approval && !isTransient(err)) {
          const request = await lockPendingOrNone(tx, approval.request.commandId);
          if (request) {
            await decideRequest(tx, request.commandId, { status: 'FAILED', checker: approval.checker, decidedAt: approval.approvedAt, outcomeCommandId: id });
            await addOutboxEvents(tx, [makerCheckerEvent('failed', request, { checkerId: approval.checker.actorId, outcomeCommandId: id })], { commandId: id });
          }
        }
      });
    } catch (auditErr) {
      log.error('Could not record a failed command in command_log', {
        tenant: prepared.principal.tenantKey,
        type: prepared.definition.type,
        err: auditErr
      });
    }
  }
}

function isTransient(err: unknown): boolean {
  return err instanceof TxConflictError || err instanceof TxTimeoutError || err instanceof CommandInProgressError;
}

async function lockPendingOrNone(tx: TxHandle, auditId: number): Promise<MakerCheckerRequest | undefined> {
  try {
    return await lockPending(tx, auditId);
  } catch {
    return undefined;
  }
}

/** The application's bus, over `commandRegistry`. */
export const commandBus = new CommandBus();
