/**
 * Holds (ADR-011; architecture review §3.2 "one holds/liens model"): CASA liens, FD collateral holds, card
 * authorisations and guarantor deposits are all `account_hold` rows.
 *
 * - A hold reserves an amount of the engine's held component (`ProductEngine.holds`); `applyEvent`
 *   refuses a movement that would take the component below the active holds.
 * - Active: not released and not expired (an expiry date is the last day it holds).
 * - A hold is released once and never deleted (the database refuses anything else).
 * - A kind whose engine takes no holds refuses them; so does a closed account.
 */

import { DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import type { Principal } from '../../platform/iam/principal.js';
import { Money } from '../../platform/money/index.js';
import { withCapability, type TxHandle } from '../../platform/tx/index.js';
import { accountNotFound, findAccount, floorOf, heldTotal, type AccountContext } from './accounts.js';
import { productEngines, type AccountRef, type IdSpace } from './engine.js';

const actorOf = (p: Principal): string => p.username ?? `${p.actorType}:${p.actorId}`;

export interface Hold {
  id: number;
  account: AccountRef;
  amount: Money;
  reason: string;
  reference?: string;
  placedOn: string;
  expiresOn?: string;
  releasedOn?: string;
}

export interface PlaceHoldInput {
  amount: Money;
  /** e.g. LIEN, COLLATERAL, CARD_AUTHORISATION, GUARANTOR */
  reason: string;
  reference?: string;
  expiresOn?: string;
}

const holdNotFound = (id: number) => new EntityNotFoundError('error.msg.account.hold.id.invalid', `Hold with identifier ${id} does not exist`, id);

export async function placeHold(ctx: AccountContext, ref: AccountRef, input: PlaceHoldInput): Promise<Hold> {
  return withCapability('kernel', async (tx) => {
    const account = await findAccount(tx, ref, { lock: true });
    if (!account) throw accountNotFound(ref);
    const engine = productEngines.get(account.kind);
    if (!engine.holds) {
      throw new DomainRuleError(`error.msg.${engine.resource}.holds.not.supported`, `${account.kind} accounts take no holds`, ref.id);
    }
    if (account.closedOn !== undefined) {
      throw new DomainRuleError(`error.msg.${engine.resource}.hold.account.closed`, `${engine.resource} ${ref.id} is closed`, ref.id);
    }
    if (input.amount.currency.code !== account.currency) throw new Error(`A ${input.amount.currency.code} hold on a ${account.currency} account`);
    if (!input.amount.isPositive()) {
      throw new DomainRuleError(`error.msg.${engine.resource}.hold.amount.not.positive`, 'A hold must be for more than zero', ref.id);
    }
    if (input.expiresOn !== undefined && input.expiresOn < ctx.businessDate) {
      throw new DomainRuleError(`error.msg.${engine.resource}.hold.expiry.in.the.past`, `A hold cannot expire before ${ctx.businessDate}`, input.expiresOn);
    }
    const [row] = await tx.query<{ id: string }>(
      `INSERT INTO account_hold (id_space, account_id, amount, reason, reference, placed_on, expires_on, command_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [ref.space, ref.id, input.amount.toDb(), input.reason, input.reference ?? null, ctx.businessDate, input.expiresOn ?? null, ctx.commandId, actorOf(ctx.principal)]
    );
    const id = Number(row!.id);
    ctx.emit?.({
      type: 'account.hold_placed',
      aggregate: { type: 'financial_account', id: ref.id },
      data: { idSpace: ref.space, accountId: ref.id, holdId: id, amount: input.amount.toDb(), reason: input.reason, expiresOn: input.expiresOn ?? null }
    });
    return (await findHold(tx, id))!;
  });
}

export async function releaseHold(ctx: AccountContext, holdId: number): Promise<Hold> {
  return withCapability('kernel', async (tx) => {
    const [locked] = await tx.query<{ id_space: IdSpace; account_id: string; released_on: string | null }>(
      'SELECT id_space, account_id, released_on FROM account_hold WHERE id = $1 FOR UPDATE',
      [holdId]
    );
    if (!locked) throw holdNotFound(holdId);
    if (locked.released_on !== null) {
      throw new DomainRuleError('error.msg.account.hold.already.released', `Hold ${holdId} is already released`, holdId);
    }
    await tx.execute('UPDATE account_hold SET released_on = $2, released_by_command = $3 WHERE id = $1', [holdId, ctx.businessDate, ctx.commandId]);
    ctx.emit?.({
      type: 'account.hold_released',
      aggregate: { type: 'financial_account', id: Number(locked.account_id) },
      data: { idSpace: locked.id_space, accountId: Number(locked.account_id), holdId }
    });
    return (await findHold(tx, holdId))!;
  });
}

interface HoldRow {
  id: string;
  id_space: IdSpace;
  account_id: string;
  amount: string;
  currency_code: string;
  reason: string;
  reference: string | null;
  placed_on: string;
  expires_on: string | null;
  released_on: string | null;
}

const SELECT_HOLD = `
  SELECT h.id, h.id_space, h.account_id, h.amount, a.currency_code, h.reason, h.reference, to_char(h.placed_on, 'YYYY-MM-DD') AS placed_on,
         to_char(h.expires_on, 'YYYY-MM-DD') AS expires_on, to_char(h.released_on, 'YYYY-MM-DD') AS released_on
    FROM account_hold h JOIN financial_account a ON a.id_space = h.id_space AND a.id = h.account_id`;

function hold(row: HoldRow): Hold {
  return {
    id: Number(row.id),
    account: { space: row.id_space, id: Number(row.account_id) },
    amount: Money.fromDb(row.amount, row.currency_code),
    reason: row.reason,
    ...(row.reference !== null ? { reference: row.reference } : {}),
    placedOn: row.placed_on,
    ...(row.expires_on !== null ? { expiresOn: row.expires_on } : {}),
    ...(row.released_on !== null ? { releasedOn: row.released_on } : {})
  };
}

export async function findHold(tx: TxHandle, id: number): Promise<Hold | undefined> {
  const [row] = await tx.query<HoldRow>(`${SELECT_HOLD} WHERE h.id = $1`, [id]);
  return row ? hold(row) : undefined;
}

/** An account's holds, oldest first; with `activeOn`, only those active that day. */
export async function listHolds(tx: TxHandle, ref: AccountRef, options: { activeOn?: string } = {}): Promise<Hold[]> {
  const active = options.activeOn !== undefined ? ' AND h.released_on IS NULL AND (h.expires_on IS NULL OR h.expires_on >= $3)' : '';
  const rows = await tx.query<HoldRow>(
    `${SELECT_HOLD} WHERE h.id_space = $1 AND h.account_id = $2${active} ORDER BY h.id`,
    options.activeOn !== undefined ? [ref.space, ref.id, options.activeOn] : [ref.space, ref.id]
  );
  return rows.map(hold);
}

/** The held component less the active holds on `asOf` and the engine's floor (FR-SAV-06: ledger − holds − minimum balance + overdraft limit). */
export async function availableBalance(tx: TxHandle, ref: AccountRef, asOf: string): Promise<Money> {
  const account = await findAccount(tx, ref);
  if (!account) throw accountNotFound(ref);
  const engine = productEngines.get(account.kind);
  if (!engine.holds) throw new Error(`${account.kind} accounts take no holds`);
  const [row] = await tx.query<{ amount: string }>('SELECT amount FROM account_balance WHERE id_space = $1 AND account_id = $2 AND component = $3', [
    ref.space,
    ref.id,
    engine.holds.component
  ]);
  return Money.fromDb(row!.amount, account.currency).minus(await heldTotal(tx, ref, account.currency, asOf)).minus(floorOf(engine, account));
}
