/**
 * The command bus (ADR-005; processing §1). Every state change goes through `execute`:
 *
 *   authorise → validate → idempotency key → transaction {
 *     idempotency lock and lookup (replay, 409, or wait then 425) → transaction limits →
 *     handler (under its capability's DB role, S11) →
 *     command_log (SUCCEEDED, hash chain) → entity_audit → outbox events → stored response
 *   } → commit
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
 */

import config from '../../config/index.js';
import log from '../../services/logger/index.js';
import type { Principal } from '../iam/principal.js';
import { hasPermission } from '../iam/permissions.js';
import type { Money } from '../money/index.js';
import { readBusinessDate } from '../business-date/store.js';
import { tenantDirectory } from '../tenancy/registry.js';
import { currentTx, TxConflictError, TxUsageError, withCapability, withTenantTx, type TxHandle } from '../tx/index.js';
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

  async execute(type: string, input: unknown, options: ExecuteOptions): Promise<CommandOutcome> {
    if (currentTx()) throw new TxUsageError('A command opens its own transaction; do not execute one inside another');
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
        stage.running = true;
        const businessDate = await readBusinessDate(tx);
        if (prepared.amount) await checkTransactionLimits(tx, tenantKey, principal, definition.permission, prepared.amount, businessDate);

        const commandId = await reserveCommandId(tx);
        const changes: EntityChange[] = [];
        const events: OutboxEventInput[] = [];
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
          tx,
          audit: (change) => {
            changes.push(change);
          },
          emit: (event) => {
            checkEvent(event);
            events.push(event);
          }
        }));
        const body = commandProcessingResult(output.result ?? {});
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
        await addOutboxEvents(tx, events, { commandId, businessDate: writtenOn });
        if (claim) await storeResponse(tx, principal.actorId, claim, { status: 200, json, commandId });
        return { status: 200, body, json, servedFromCache: false, commandId };
      });
    } catch (err) {
      if (!stage.running) {
        if (err instanceof TxConflictError && err.reason === 'LOCK_TIMEOUT') throw new CommandInProgressError();
        throw err;
      }
      return this.refuse(prepared, err instanceof TransactionLimitExceededError ? 'REJECTED' : 'FAILED', err);
    }
  }

  private logFields(prepared: Prepared, status: FinalStatus) {
    const { definition, principal } = prepared;
    return {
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
    try {
      await withTenantTx(prepared.principal.tenantKey, (tx) => appendCommandLog(tx, { ...this.logFields(prepared, status), error: summariseError(err) }));
    } catch (auditErr) {
      log.error('Could not record a failed command in command_log', {
        tenant: prepared.principal.tenantKey,
        type: prepared.definition.type,
        err: auditErr
      });
    }
    throw err;
  }
}

/** The application's bus, over `commandRegistry`. */
export const commandBus = new CommandBus();
