/**
 * Close-of-business step slots (05-modules/cob-jobs.md FR-COB-02/03; ADR-011 "COB step slots").
 *
 * The platform runs COB; capabilities say what it runs over and what it does:
 * - a **target** is a population of items (LOAN: active, overpaid and written-off loans), read under its
 *   capability's role, ascending by id;
 * - a **step** is one thing done to an item for a COB date, under its capability's role, in `order`
 *   (FR-COB-03 numbering below); every step of an item runs in one transaction, which also stamps the
 *   item, so a step must give the same result run once or again for a date (it reads state as of the date);
 * - a **tenant step** runs once a run's items are all done (FR-COB-04: report snapshots, the trial-balance
 *   check).
 *
 * Registration happens when a capability's module loads (its register.ts), like commands.
 */

import type { Configuration } from '../configuration/store.js';
import type { Principal } from '../iam/principal.js';
import type { OutboxEventInput } from '../outbox/index.js';
import type { Capability } from '../tenancy/capabilities.js';
import type { TxHandle } from '../tx/index.js';

/** FR-COB-03's order; a capability picks the slot its step fills. */
export const COB_STEP_ORDER = Object.freeze({
  DUE: 10,
  ARREARS: 20,
  PENALTIES: 30,
  ACCRUAL: 40,
  CLASSIFICATION: 50,
  NPA: 60,
  INVARIANTS: 90
});

export interface CobItemContext {
  readonly tx: TxHandle;
  readonly tenantKey: string;
  readonly target: string;
  readonly itemId: number;
  /** The date being closed. */
  readonly cobDate: string;
  /** The date the item was last closed, if it ever was. */
  readonly lastCobDate?: string;
  readonly businessDate: string;
  /** The command postings name: the run's START_COB, or the online command an inline COB runs before. */
  readonly commandId: number;
  readonly principal: Principal;
  /** True when run inline, before an online command (FR-COB-05). */
  readonly inline: boolean;
  /**
   * The tenant settings (`/configurations`) the target's steps named in `settings`, by name, read before
   * the steps: a step runs under its capability's role, which cannot read the settings table.
   */
  readonly settings: ReadonlyMap<string, Configuration>;
  emit(event: OutboxEventInput): void;
}

export interface CobTarget {
  readonly name: string;
  readonly capability: Capability;
  /** The items due for close of business on `cobDate`, ascending; with a range, only those in it. */
  eligible(tx: TxHandle, cobDate: string, range?: { fromId: number; toId: number }): Promise<number[]>;
  /**
   * True when the item is held out of close of business (a loan on integrity hold, BR-COB-07): its steps
   * do not run and it is not stamped, so it is closed again once released. Runs under the target's role.
   */
  held?(tx: TxHandle, itemId: number): Promise<boolean>;
}

export interface CobStep {
  readonly target: string;
  readonly name: string;
  readonly order: number;
  readonly capability: Capability;
  /** The tenant settings the step reads (`ctx.settings`), by name. */
  readonly settings?: readonly string[];
  run(ctx: CobItemContext): Promise<void>;
}

export interface CobTenantContext {
  readonly tx: TxHandle;
  readonly tenantKey: string;
  readonly cobDate: string;
  readonly runId: number;
  /** Recorded on the run (`cob_run.stats`). */
  readonly stats: Record<string, unknown>;
}

export interface CobTenantStep {
  readonly name: string;
  readonly order: number;
  /** The capability whose role the step runs under; the tenant's owner role when absent. */
  readonly capability?: Capability;
  run(ctx: CobTenantContext): Promise<void>;
}

export class CobRegistry {
  private readonly targetsByName = new Map<string, CobTarget>();
  private readonly stepsByTarget = new Map<string, CobStep[]>();
  private readonly tenant: CobTenantStep[] = [];

  registerTarget(target: CobTarget): this {
    if (!/^[A-Z][A-Z_]*$/.test(target.name)) throw new Error(`COB target name "${target.name}" must be upper case`);
    if (this.targetsByName.has(target.name)) throw new Error(`COB target ${target.name} is already registered`);
    this.targetsByName.set(target.name, target);
    return this;
  }

  registerStep(step: CobStep): this {
    if (!this.targetsByName.has(step.target)) throw new Error(`COB step ${step.name}: no target ${step.target}`);
    const steps = this.stepsByTarget.get(step.target) ?? [];
    if (steps.some((s) => s.name === step.name)) throw new Error(`COB step ${step.target}.${step.name} is already registered`);
    if (steps.some((s) => s.order === step.order)) throw new Error(`COB step ${step.target}.${step.name}: order ${step.order} is taken`);
    this.stepsByTarget.set(step.target, [...steps, step].sort((a, b) => a.order - b.order));
    return this;
  }

  registerTenantStep(step: CobTenantStep): this {
    if (this.tenant.some((s) => s.name === step.name)) throw new Error(`COB tenant step ${step.name} is already registered`);
    this.tenant.push(step);
    this.tenant.sort((a, b) => a.order - b.order);
    return this;
  }

  targets(): CobTarget[] {
    return [...this.targetsByName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  target(name: string): CobTarget | undefined {
    return this.targetsByName.get(name);
  }

  steps(target: string): readonly CobStep[] {
    return this.stepsByTarget.get(target) ?? [];
  }

  tenantSteps(): readonly CobTenantStep[] {
    return this.tenant;
  }

  /** For tests: forget a step. */
  unregisterStep(target: string, name: string): void {
    this.stepsByTarget.set(
      target,
      this.steps(target).filter((s) => s.name !== name)
    );
  }
}

export const cobRegistry = new CobRegistry();

/**
 * Inline COB (FR-COB-05), as the command bus calls it before a command that names a COB item. Set by the
 * COB runner when it loads; absent, the bus runs no inline COB.
 */
export type InlineCob = (ctx: Omit<CobItemContext, 'cobDate' | 'lastCobDate' | 'inline' | 'settings'>) => Promise<void>;

let inline: InlineCob | undefined;

export function setInlineCob(fn: InlineCob | undefined): void {
  inline = fn;
}

export function inlineCob(): InlineCob | undefined {
  return inline;
}
