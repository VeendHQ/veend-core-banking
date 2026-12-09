/**
 * Reading the tenant's business and COB dates (FR-PLT-08), inside a tenant transaction.
 */

import type { TxHandle } from '../tx/index.js';

export interface BusinessDates {
  /** BUSINESS_DATE: the date business is done on. */
  business: string;
  /** COB_DATE: the date close of business processes (business − 1 unless set otherwise). */
  cob: string;
}

export class BusinessDateNotInitialisedError extends Error {
  readonly name = 'BusinessDateNotInitialisedError';
  constructor(schema: string) {
    super(`${schema}.business_date has no rows; the tenant schema is not fully migrated`);
  }
}

/** Both dates. `forUpdate` locks the rows until the transaction ends. */
export async function readBusinessDates(tx: TxHandle, options: { forUpdate?: boolean } = {}): Promise<BusinessDates> {
  const rows = await tx.query<{ type: 'BUSINESS' | 'COB'; date: string }>(
    `SELECT type, date FROM business_date ORDER BY type${options.forUpdate ? ' FOR UPDATE' : ''}`
  );
  const business = rows.find((r) => r.type === 'BUSINESS')?.date;
  const cob = rows.find((r) => r.type === 'COB')?.date;
  if (!business || !cob) throw new BusinessDateNotInitialisedError(tx.schema);
  return { business, cob };
}

/** The business date alone. */
export async function readBusinessDate(tx: TxHandle): Promise<string> {
  const [row] = await tx.query<{ date: string }>("SELECT date FROM business_date WHERE type = 'BUSINESS'");
  if (!row) throw new BusinessDateNotInitialisedError(tx.schema);
  return row.date;
}
