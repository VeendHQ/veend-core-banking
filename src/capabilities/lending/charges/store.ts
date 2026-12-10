/** Reading charge definitions (05-modules/charges.md §5). */

import type { TxHandle } from '../../../platform/tx/index.js';
import { EntityNotFoundError } from '../../../platform/commands/errors.js';
import { idOf, plainDecimal } from '../shared.js';
import type { Charge, ChargeCalculationType, ChargeTimeType } from './types.js';

interface ChargeRow {
  id: string;
  name: string;
  currency_code: string;
  amount: string;
  time_type: number;
  calculation_type: number;
  payment_mode: number;
  is_penalty: boolean;
  active: boolean;
  min_cap: string | null;
  max_cap: string | null;
  fee_interval: number | null;
  fee_frequency: number | null;
}

const SELECT = `SELECT id, name, currency_code, amount::text AS amount, time_type, calculation_type, payment_mode, is_penalty, active,
                       min_cap::text AS min_cap, max_cap::text AS max_cap, fee_interval, fee_frequency
                  FROM charge`;

function charge(row: ChargeRow): Charge {
  return {
    id: idOf(row.id),
    name: row.name,
    currencyCode: row.currency_code,
    amount: plainDecimal(row.amount),
    timeType: Number(row.time_type) as ChargeTimeType,
    calculationType: Number(row.calculation_type) as ChargeCalculationType,
    paymentMode: Number(row.payment_mode),
    penalty: row.is_penalty,
    active: row.active,
    ...(row.min_cap !== null ? { minCap: plainDecimal(row.min_cap) } : {}),
    ...(row.max_cap !== null ? { maxCap: plainDecimal(row.max_cap) } : {}),
    ...(row.fee_interval !== null ? { feeInterval: Number(row.fee_interval) } : {}),
    ...(row.fee_frequency !== null ? { feeFrequency: Number(row.fee_frequency) } : {})
  };
}

/** Charges that are not deleted, by id. */
export async function listCharges(tx: TxHandle): Promise<Charge[]> {
  return (await tx.query<ChargeRow>(`${SELECT} WHERE NOT deleted ORDER BY id`)).map(charge);
}

export async function findCharge(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<Charge | undefined> {
  const [row] = await tx.query<ChargeRow>(`${SELECT} WHERE id = $1 AND NOT deleted${options.lock ? ' FOR UPDATE' : ''}`, [id]);
  return row ? charge(row) : undefined;
}

/** The charges with these ids (not deleted), in the order given; missing ids are left out. */
export async function chargesByIds(tx: TxHandle, ids: readonly number[]): Promise<Charge[]> {
  if (!ids.length) return [];
  const rows = (await tx.query<ChargeRow>(`${SELECT} WHERE id = ANY($1::bigint[]) AND NOT deleted`, [[...ids]])).map(charge);
  const byId = new Map(rows.map((c) => [c.id, c]));
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
}

export function chargeNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.charge.id.invalid', `Charge with identifier ${id} does not exist`, id);
}
