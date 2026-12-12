/**
 * Accounts: opening, reading, status changes and events (ADR-011; architecture review §3.2).
 *
 * - `openAccount` validates the terms with the kind's engine, takes the next id in the kind's id space
 *   (or keeps a migrated account's Fineract id and moves the sequence past it), numbers the account as
 *   Fineract does by default (the id, zero-padded to 9 digits), opens every balance component at zero and
 *   records the initial status.
 * - `applyEvent` is how a capability changes an account: under a row lock, in the command's transaction,
 *   it takes the status transition, moves the balance components (never below zero unless the engine
 *   allows it; a debit on the held component never below its active holds plus the engine's floor) and posts
 *   what the engine says. The
 *   components and the ledger therefore move together.
 * - Status transitions follow the engine's machine and are recorded in `account_status_history`.
 *
 * Every function runs under the kernel role (it switches itself), inside the caller's tenant transaction.
 */

import { DataIntegrityViolationError, DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import type { Principal } from '../../platform/iam/principal.js';
import { Money } from '../../platform/money/index.js';
import { foreignKeyViolation, uniqueViolation, withCapability, type TxHandle } from '../../platform/tx/index.js';
import { post, type PostedEntry, type PostingContext, type PostingRequest } from '../accounting/contract.js';
import { ID_SPACE, productEngines, type Account, type AccountEvent, type AccountKind, type AccountRef, type IdSpace, type ProductEngine } from './engine.js';

/** What account operations need from the command they run in (the same as a posting). */
export type AccountContext = PostingContext;

const actorOf = (p: Principal): string => p.username ?? `${p.actorType}:${p.actorId}`;
const idOf = (v: string | number): number => Number(v);

interface AccountRow {
  id_space: IdSpace;
  id: string;
  kind: AccountKind;
  account_no: string;
  external_id: string | null;
  client_id: string;
  office_id: string;
  product_id: string;
  product_version: number | null;
  currency_code: string;
  status: number;
  status_date: string;
  submitted_on: string;
  activated_on: string | null;
  closed_on: string | null;
  terms: unknown;
  version: number;
}

const SELECT_ACCOUNT = `
  SELECT id_space, id, kind, account_no, external_id, client_id, office_id, product_id, product_version, currency_code, status,
         to_char(status_date, 'YYYY-MM-DD') AS status_date, to_char(submitted_on, 'YYYY-MM-DD') AS submitted_on,
         to_char(activated_on, 'YYYY-MM-DD') AS activated_on, to_char(closed_on, 'YYYY-MM-DD') AS closed_on, terms, version
    FROM financial_account`;

function account<T>(row: AccountRow): Account<T> {
  return {
    ref: { space: row.id_space, id: idOf(row.id) },
    kind: row.kind,
    accountNo: row.account_no,
    ...(row.external_id !== null ? { externalId: row.external_id } : {}),
    clientId: idOf(row.client_id),
    officeId: idOf(row.office_id),
    productId: idOf(row.product_id),
    ...(row.product_version !== null ? { productVersion: Number(row.product_version) } : {}),
    currency: row.currency_code,
    status: Number(row.status),
    statusDate: row.status_date,
    submittedOn: row.submitted_on,
    ...(row.activated_on !== null ? { activatedOn: row.activated_on } : {}),
    ...(row.closed_on !== null ? { closedOn: row.closed_on } : {}),
    terms: row.terms as T,
    version: Number(row.version)
  };
}

/** Fineract's not-found codes per id space. */
export function accountNotFound(ref: AccountRef): EntityNotFoundError {
  return ref.space === 'LOAN'
    ? new EntityNotFoundError('error.msg.loan.id.invalid', `Loan with identifier ${ref.id} does not exist`, ref.id)
    : new EntityNotFoundError('error.msg.saving.account.id.invalid', `Savings account with identifier ${ref.id} does not exist`, ref.id);
}

export async function findAccount<T = unknown>(tx: TxHandle, ref: AccountRef, options: { lock?: boolean } = {}): Promise<Account<T> | undefined> {
  // Reused within the transaction until something is written or locked (close of business reads an
  // account in each of its steps).
  const [row] = await tx.query<AccountRow>(`${SELECT_ACCOUNT} WHERE id_space = $1 AND id = $2${options.lock ? ' FOR UPDATE' : ''}`, [ref.space, ref.id], {
    reuse: true
  });
  return row ? account<T>(row) : undefined;
}

async function getAccount<T>(tx: TxHandle, ref: AccountRef, lock = false): Promise<Account<T>> {
  const found = await findAccount<T>(tx, ref, { lock });
  if (!found) throw accountNotFound(ref);
  return found;
}

/** An account's balance components. */
export async function accountBalances(tx: TxHandle, ref: AccountRef, currency: string): Promise<Map<string, Money>> {
  const rows = await tx.query<{ component: string; amount: string }>(
    'SELECT component, amount FROM account_balance WHERE id_space = $1 AND account_id = $2 ORDER BY component',
    [ref.space, ref.id],
    { reuse: true }
  );
  return new Map(rows.map((r) => [r.component, Money.fromDb(r.amount, currency)]));
}

/** Sum of the active holds (not released, not expired on `asOf`). */
export async function heldTotal(tx: TxHandle, ref: AccountRef, currency: string, asOf: string): Promise<Money> {
  const [row] = await tx.query<{ total: string | null }>(
    `SELECT sum(amount) AS total FROM account_hold
      WHERE id_space = $1 AND account_id = $2 AND released_on IS NULL AND (expires_on IS NULL OR expires_on >= $3)`,
    [ref.space, ref.id, asOf]
  );
  return row?.total ? Money.fromDb(row.total, currency) : Money.zero(currency);
}

// ------------------------------------------------------------------------------------------- open

export interface OpenAccountInput<Terms> {
  kind: AccountKind;
  /** A migrated account's Fineract id; new accounts take the next id in their space. */
  id?: number;
  accountNo?: string;
  externalId?: string;
  clientId: number;
  officeId: number;
  productId: number;
  productVersion?: number;
  currency: string;
  terms: Terms;
  submittedOn: string;
}

const SEQUENCE: Record<IdSpace, string> = { LOAN: 'financial_account_loan_id_seq', SAVINGS: 'financial_account_savings_id_seq' };

export async function openAccount<Terms>(ctx: AccountContext, input: OpenAccountInput<Terms>): Promise<Account<Terms>> {
  const engine = productEngines.get<Terms>(input.kind);
  engine.validateTerms(input.terms);
  const space = ID_SPACE[input.kind];
  return withCapability('kernel', async (tx) => {
    let id: number;
    if (input.id !== undefined) {
      id = input.id;
      // Keep later ids above a migrated one (07-migration-strategy §5.2).
      await tx.query(`SELECT setval('${SEQUENCE[space]}', GREATEST($1::bigint, (SELECT last_value FROM ${SEQUENCE[space]})))`, [id]);
    } else {
      const [row] = await tx.query<{ id: string }>(`SELECT nextval('${SEQUENCE[space]}') AS id`);
      id = idOf(row!.id);
    }
    const machine = engine.statusTransitions;
    try {
      await tx.execute(
        `INSERT INTO financial_account (id_space, id, kind, account_no, external_id, client_id, office_id, product_id, product_version,
                                        currency_code, status, status_date, submitted_on, terms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13)`,
        [
          space,
          id,
          input.kind,
          input.accountNo ?? String(id).padStart(9, '0'),
          input.externalId ?? null,
          input.clientId,
          input.officeId,
          input.productId,
          input.productVersion ?? null,
          input.currency,
          machine.initial,
          input.submittedOn,
          JSON.stringify(input.terms)
        ]
      );
    } catch (err) {
      throw openError(err, engine, input);
    }
    for (const c of engine.openingComponents(input.terms)) {
      await tx.execute('INSERT INTO account_balance (id_space, account_id, component) VALUES ($1, $2, $3)', [space, id, c.name]);
    }
    await recordStatus(ctx, tx, { space, id }, undefined, machine.initial, 'submit', input.submittedOn);
    const opened = await getAccount<Terms>(tx, { space, id });
    ctx.emit?.({
      type: 'account.opened',
      aggregate: { type: 'financial_account', id, ...(opened.externalId ? { externalId: opened.externalId } : {}) },
      data: { kind: opened.kind, idSpace: space, id, accountNo: opened.accountNo, clientId: opened.clientId, productId: opened.productId, status: opened.status }
    });
    return opened;
  });
}

function openError(err: unknown, engine: ProductEngine<never> | ProductEngine<unknown>, input: OpenAccountInput<unknown>): unknown {
  const unique = uniqueViolation(err);
  if (unique === 'financial_account_account_no_unique') {
    return new DataIntegrityViolationError(
      `error.msg.${engine.resource}.duplicate.accountNo`,
      `An account with account number ${input.accountNo} already exists`,
      'accountNo',
      input.accountNo
    );
  }
  if (unique === 'financial_account_external_id_unique') {
    return new DataIntegrityViolationError(
      `error.msg.${engine.resource}.duplicate.externalId`,
      `An account with external id ${input.externalId} already exists`,
      'externalId',
      input.externalId
    );
  }
  if (unique === 'financial_account_pkey') {
    return new DataIntegrityViolationError(`error.msg.${engine.resource}.duplicate.id`, `An account with id ${input.id} already exists`, 'id', input.id);
  }
  const fk = foreignKeyViolation(err);
  if (fk === 'financial_account_client_id_fkey') {
    return new EntityNotFoundError('error.msg.client.id.invalid', `Client with identifier ${input.clientId} does not exist`, input.clientId);
  }
  if (fk === 'financial_account_office_id_fkey') {
    return new EntityNotFoundError('error.msg.office.id.invalid', `Office with identifier ${input.officeId} does not exist`, input.officeId);
  }
  if (fk === 'financial_account_currency_code_fkey') {
    return new EntityNotFoundError('error.msg.currency.currencyCode.invalid', `Currency ${input.currency} does not exist`, input.currency);
  }
  return err;
}

/** Replace an account's terms (before approval, a loan's terms can change), validated by its engine. */
export async function updateTerms<Terms>(ctx: AccountContext, ref: AccountRef, terms: Terms): Promise<Account<Terms>> {
  return withCapability('kernel', async (tx) => {
    const before = await getAccount<Terms>(tx, ref, true);
    const engine = productEngines.get<Terms>(before.kind);
    engine.validateTerms(terms);
    await tx.execute('UPDATE financial_account SET terms = $3, version = version + 1, updated_at = now() WHERE id_space = $1 AND id = $2', [
      ref.space,
      ref.id,
      JSON.stringify(terms)
    ]);
    ctx.emit?.({ type: 'account.terms_changed', aggregate: { type: 'financial_account', id: ref.id }, data: { kind: before.kind, idSpace: ref.space, id: ref.id } });
    return getAccount<Terms>(tx, ref);
  });
}

// ----------------------------------------------------------------------------------------- status

async function recordStatus(ctx: AccountContext, tx: TxHandle, ref: AccountRef, from: number | undefined, to: number, transition: string, onDate: string): Promise<void> {
  await tx.execute(
    `INSERT INTO account_status_history (id_space, account_id, from_status, to_status, transition, on_date, command_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [ref.space, ref.id, from ?? null, to, transition, onDate, ctx.commandId, actorOf(ctx.principal)]
  );
}

async function takeTransition<T>(ctx: AccountContext, tx: TxHandle, engine: ProductEngine<T>, before: Account<T>, name: string, onDate: string): Promise<void> {
  const t = engine.statusTransitions.transitions[name];
  if (!t) throw new Error(`${engine.kind}: the engine has no transition "${name}"`);
  if (!t.from.includes(before.status)) {
    throw new DomainRuleError(
      t.refusal ?? `error.msg.${engine.resource}.${name}.not.allowed`,
      `The ${engine.resource} with identifier ${before.ref.id} cannot ${name}: its status is ${before.status}`,
      before.ref.id,
      before.status
    );
  }
  await tx.execute(
    `UPDATE financial_account SET status = $3, status_date = $4,
       activated_on = CASE WHEN $5::boolean THEN $4::date WHEN $7::boolean THEN NULL ELSE activated_on END,
       closed_on = CASE WHEN $6::boolean THEN $4::date WHEN $8::boolean THEN NULL ELSE closed_on END
     WHERE id_space = $1 AND id = $2`,
    [before.ref.space, before.ref.id, t.to, onDate, t.activates === true, t.closes === true, t.undoesActivation === true, t.reopens === true]
  );
  await recordStatus(ctx, tx, before.ref, before.status, t.to, name, onDate);
  ctx.emit?.({
    type: 'account.status_changed',
    aggregate: { type: 'financial_account', id: before.ref.id },
    data: { kind: before.kind, idSpace: before.ref.space, id: before.ref.id, from: before.status, to: t.to, transition: name, onDate }
  });
}

export interface StatusChange {
  fromStatus?: number;
  toStatus: number;
  transition: string;
  onDate: string;
  createdBy: string;
}

export async function statusHistory(tx: TxHandle, ref: AccountRef): Promise<StatusChange[]> {
  const rows = await tx.query<{ from_status: number | null; to_status: number; transition: string; on_date: string; created_by: string }>(
    `SELECT from_status, to_status, transition, to_char(on_date, 'YYYY-MM-DD') AS on_date, created_by
       FROM account_status_history WHERE id_space = $1 AND account_id = $2 ORDER BY id`,
    [ref.space, ref.id]
  );
  return rows.map((r) => ({
    ...(r.from_status !== null ? { fromStatus: Number(r.from_status) } : {}),
    toStatus: Number(r.to_status),
    transition: r.transition,
    onDate: r.on_date,
    createdBy: r.created_by
  }));
}

// ------------------------------------------------------------------------------------------ events

export interface AppliedEvent<Terms> {
  account: Account<Terms>;
  balances: Map<string, Money>;
  entries: PostedEntry[];
}

/**
 * The ids of a kind's accounts in the given statuses, ascending (kernel API 1.1.0, for close of business:
 * FR-COB-02). `activatedBy` keeps those activated on or before that date; `fromId`/`toId` bound the range.
 */
export async function listAccountIds(
  tx: TxHandle,
  filter: { kind: AccountKind; statuses: readonly number[]; activatedBy?: string; fromId?: number; toId?: number }
): Promise<number[]> {
  return withCapability('kernel', async () => {
    const rows = await tx.query<{ id: string }>(
      `SELECT id FROM financial_account
        WHERE kind = $1 AND status = ANY($2::smallint[])
          AND ($3::date IS NULL OR activated_on <= $3::date)
          AND ($4::bigint IS NULL OR id >= $4) AND ($5::bigint IS NULL OR id <= $5)
        ORDER BY id`,
      [filter.kind, [...filter.statuses], filter.activatedBy ?? null, filter.fromId ?? null, filter.toId ?? null]
    );
    return rows.map((r) => Number(r.id));
  });
}

/** The engine's floor for the account (zero when it declares none), in the account's currency. */
export function floorOf<Terms>(engine: ProductEngine<Terms>, account: Account<Terms>): Money {
  const floor = engine.holds?.floor?.(account) ?? Money.zero(account.currency);
  if (floor.currency.code !== account.currency) throw new Error(`${account.kind} ${account.ref.id}: a ${floor.currency.code} floor on a ${account.currency} account`);
  return floor;
}

/**
 * Apply an event to an account: transition, movements and postings, together. The caller (a capability
 * command) decides the event; the kernel keeps the account, its components and the ledger consistent.
 */
export async function applyEvent<Terms>(ctx: AccountContext, ref: AccountRef, event: AccountEvent): Promise<AppliedEvent<Terms>> {
  return withCapability('kernel', async (tx) => {
    const before = await getAccount<Terms>(tx, ref, true);
    const engine = productEngines.get<Terms>(before.kind);
    if (event.transition !== undefined) await takeTransition(ctx, tx, engine, before, event.transition, event.valueDate);

    const balances = await accountBalances(tx, ref, before.currency);
    const specs = new Map(engine.openingComponents(before.terms).map((c) => [c.name, c]));
    for (const [component, delta] of Object.entries(event.movements ?? {})) {
      const current = balances.get(component);
      if (current === undefined || !specs.has(component)) throw new Error(`${before.kind} ${ref.id}: no balance component ${component}`);
      if (delta.currency.code !== before.currency) throw new Error(`${before.kind} ${ref.id}: a ${delta.currency.code} movement on a ${before.currency} account`);
      const next = current.plus(delta);
      if (next.isNegative() && !specs.get(component)!.allowNegative) {
        throw new DomainRuleError(
          `error.msg.${engine.resource}.${component.toLowerCase()}.cannot.be.negative`,
          `The ${component} balance of ${engine.resource} ${ref.id} cannot go below zero`,
          ref.id
        );
      }
      if (engine.holds?.component === component && delta.isNegative()) {
        const held = await heldTotal(tx, ref, before.currency, ctx.businessDate);
        const floor = floorOf(engine, before);
        if (next.minus(held).isLessThan(floor)) {
          throw new DomainRuleError(
            `error.msg.${engine.resource}.insufficient.available.balance`,
            `${engine.resource} ${ref.id}: ${held.toDb()} is on hold and ${floor.toDb()} must stay; the balance cannot go below ${held.plus(floor).toDb()}`,
            ref.id
          );
        }
      }
      balances.set(component, next);
      await tx.execute('UPDATE account_balance SET amount = $4 WHERE id_space = $1 AND account_id = $2 AND component = $3', [
        ref.space,
        ref.id,
        component,
        next.toDb()
      ]);
    }

    const after = { ...before, ...(event.transition !== undefined ? await getAccount<Terms>(tx, ref) : {}) };
    const requests: PostingRequest[] = engine.postingRequests(after, event).map((p) => ({
      ...p,
      product: { type: before.kind, id: before.productId },
      officeId: before.officeId,
      currency: before.currency,
      valueDate: p.valueDate ?? event.valueDate,
      ...(p.paymentTypeId !== undefined || event.paymentTypeId !== undefined ? { paymentTypeId: p.paymentTypeId ?? event.paymentTypeId } : {}),
      ...(ref.space === 'LOAN' ? { loanId: ref.id } : { savingsId: ref.id }),
      clientId: before.clientId,
      source: event.source
    }));
    const entries = requests.length > 0 ? await post({ ...ctx, tx }, requests) : [];
    await tx.execute('UPDATE financial_account SET version = version + 1, updated_at = now() WHERE id_space = $1 AND id = $2', [ref.space, ref.id]);
    return { account: await getAccount<Terms>(tx, ref), balances, entries };
  });
}
