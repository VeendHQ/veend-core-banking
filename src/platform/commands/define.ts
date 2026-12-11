/**
 * Command definitions and the registry (ADR-005; platform-core §7).
 *
 * Each state change is one command type, declared once with `defineCommand`:
 *
 *   export const createClient = defineCommand({
 *     type: 'CREATE_CLIENT',
 *     permission: 'CREATE_CLIENT',
 *     resource: 'client',
 *     capability: 'kernel',
 *     schema: z.object({ ... }),
 *     idempotency: 'optional',
 *     async handle({ tx, payload, audit }) { ...; return { result: { clientId, resourceId: clientId } }; }
 *   });
 *   commandRegistry.register(createClient);
 *
 * The bus (./bus.ts) does everything around the handler: permission, validation, idempotency, limits,
 * the transaction, `command_log`, `entity_audit`, outbox events and the stored response. Handlers only touch their
 * own tables through `tx`. A command that names a `capability` runs its handler under that capability's DB
 * role and schemas (S11, ../tx/tx.ts `withCapability`), so the database enforces "own tables only".
 */

import type { z, ZodTypeAny } from 'zod';
import type { Money } from '../money/index.js';
import type { Principal } from '../iam/principal.js';
import type { OutboxEventInput } from '../outbox/events.js';
import type { TxHandle } from '../tx/index.js';
import type { Configuration } from '../configuration/store.js';
import { isCapability, type Capability } from '../tenancy/capabilities.js';
import { CommandDefinitionError } from './errors.js';
import type { CommandProcessingResult } from './result.js';

/**
 * `required`: callers must send an `Idempotency-Key`, except Fineract-compat Basic callers, which get a
 * key derived from the request (api-design §2, D6 §4). Use it for money-moving commands.
 * `optional`: a key is honoured when sent (Fineract's behaviour), and nothing is derived.
 */
export type IdempotencyMode = 'required' | 'optional';

/** One entity change, recorded in `entity_audit` with the command's id. */
export interface EntityChange {
  entity: string;
  entityId?: number | string | bigint | null;
  /** The state before the command; omit for a creation. */
  before?: unknown;
  /** The state after the command; omit for a deletion. */
  after?: unknown;
}

export interface CommandContext<P> {
  readonly type: string;
  readonly tenantKey: string;
  readonly principal: Principal;
  /** The validated payload (the schema's output). */
  readonly payload: P;
  /** This command's `command_log` id, reserved before the handler runs. */
  readonly commandId: number;
  /** The tenant's business date (`YYYY-MM-DD`) when the command started (FR-PLT-08). */
  readonly businessDate: string;
  /** When the command was submitted (the bus's clock). */
  readonly submittedAt: Date;
  /** The tenant's registry settings the command may need. */
  readonly tenant: { readonly key: string; readonly timezone: string; readonly baseCurrency: string };
  /**
   * The tenant settings (`/configurations`) the definition named in `settings`, by name, read before the
   * handler: a capability's handler runs under its own role, which cannot read the settings table.
   */
  readonly settings: ReadonlyMap<string, Configuration>;
  /** The command's transaction on the tenant schema. */
  readonly tx: TxHandle;
  /** Record a change for `entity_audit` (written with the command, in the same transaction). */
  audit(change: EntityChange): void;
  /**
   * Emit an event to the outbox (ADR-006). It is written with the command, so it exists only if the
   * command commits, and carries the command's id. An invalid event fails the command.
   */
  emit(event: OutboxEventInput): void;
}

export interface CommandOutput {
  /** The response fields; the bus keeps Fineract's `CommandProcessingResult` keys only. */
  result: CommandProcessingResult;
  /** The main entity the command acted on, for `command_log.entity` / `entity_id`. */
  entity?: string;
  entityId?: number | string | bigint;
}

export interface CommandDefinition<S extends ZodTypeAny = ZodTypeAny> {
  /** `ACTION_ENTITY`, as Fineract names commands, e.g. `REPAYMENT_LOAN`. */
  readonly type: string;
  /** The permission code that authorises it (usually the same as `type`). */
  readonly permission: string;
  /** The Fineract resource named in validation errors, e.g. `loan`. Defaults to `request`. */
  readonly resource?: string;
  /**
   * The capability that owns the command (ADR-011). Its handler runs under that capability's DB role,
   * seeing only `t_<key>__<capability>` and `t_<key>__kernel`. Leave it out only for platform commands
   * (business date, IAM), whose tables live in the tenant's core schema.
   */
  readonly capability?: Capability;
  readonly schema: S;
  readonly idempotency: IdempotencyMode;
  /**
   * The fields that make two requests the same, for derived keys (`required` mode, Basic callers);
   * for example `{ loanId, amount, date, note, paymentTypeId }`. Defaults to the whole payload.
   */
  readonly deriveKey?: (payload: z.output<S>) => unknown;
  /** The amount the command moves, for transaction limits (FR-PLT-11). */
  readonly amountOf?: (payload: z.output<S>) => Money | undefined;
  /**
   * True when this request must wait for a checker whatever its permission's maker-checker setting, e.g. a
   * disbursement dated further back than the tenant allows (BR-LN-04). Runs in the command's transaction
   * before the handler, under the tenant's core role; the exemptions of maker-checker apply (platform
   * principals and CHECKER_SUPER_USER are never held).
   */
  readonly requiresChecker?: (tx: TxHandle, payload: z.output<S>, businessDate: string) => Promise<boolean>;
  /** The tenant settings the handler reads (`ctx.settings`), by name. */
  readonly settings?: readonly string[];
  /**
   * The close-of-business item the command acts on (FR-COB-05): before the handler, the bus closes it for
   * the latest started COB date if it lags behind (inline COB), in the command's transaction.
   */
  readonly cob?: { readonly target: string; readonly itemId: (payload: z.output<S>) => number | undefined };
  readonly handle: (ctx: CommandContext<z.output<S>>) => Promise<CommandOutput>;
}

/** A definition of any schema, as the registry holds them (a concrete schema type is not assignable otherwise). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyCommandDefinition = CommandDefinition<any>;

const CODE = /^[A-Z][A-Z0-9_]*$/;

/** Declare a command. Checks the declaration; register it with a `CommandRegistry` to make it runnable. */
export function defineCommand<S extends ZodTypeAny>(definition: CommandDefinition<S>): CommandDefinition<S> {
  if (!CODE.test(definition.type)) throw new CommandDefinitionError(`Command type "${definition.type}" must be ACTION_ENTITY in capitals`);
  if (!CODE.test(definition.permission)) {
    throw new CommandDefinitionError(`Command ${definition.type}: permission "${definition.permission}" is not a permission code`);
  }
  if (definition.idempotency !== 'required' && definition.idempotency !== 'optional') {
    throw new CommandDefinitionError(`Command ${definition.type}: idempotency must be "required" or "optional"`);
  }
  if (definition.capability !== undefined && !isCapability(definition.capability)) {
    throw new CommandDefinitionError(`Command ${definition.type}: unknown capability "${String(definition.capability)}"`);
  }
  return Object.freeze({ ...definition });
}

export class CommandRegistry {
  private readonly commands = new Map<string, CommandDefinition>();

  register(...definitions: AnyCommandDefinition[]): this {
    for (const definition of definitions) {
      if (this.commands.has(definition.type)) throw new CommandDefinitionError(`Command ${definition.type} is already registered`);
      this.commands.set(definition.type, definition);
    }
    return this;
  }

  get(type: string): CommandDefinition {
    const definition = this.commands.get(type);
    if (!definition) throw new CommandDefinitionError(`No command ${type} is registered`);
    return definition;
  }

  has(type: string): boolean {
    return this.commands.has(type);
  }

  list(): CommandDefinition[] {
    return [...this.commands.values()];
  }
}

/** The application's commands. Capabilities register theirs at start-up. */
export const commandRegistry = new CommandRegistry();
