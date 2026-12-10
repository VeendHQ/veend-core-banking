/**
 * Enabled currencies (Organisation FR-ORG-03, BR-ORG-05; Fineract `m_currency` + `m_organisation_currency`).
 *
 * Every ISO currency Money knows is a row; the tenant enables some of them. UPDATE_CURRENCY sets the
 * enabled list exactly, as Fineract's `PUT /currencies` does. The tenant's base currency cannot be
 * disabled. [A] BR-ORG-05's other cases (open loans, non-zero GL balances in the currency) join this
 * check when loans (P2) and the ledger (P3) exist.
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { DomainRuleError, EntityNotFoundError } from '../../platform/commands/errors.js';
import type { TxHandle } from '../../platform/tx/index.js';

export interface OrganisationCurrency {
  code: string;
  name: string;
  decimalPlaces: number;
  inMultiplesOf?: number;
  displaySymbol?: string;
  enabled: boolean;
}

interface CurrencyRow {
  code: string;
  name: string;
  digits_after_decimal: number;
  in_multiples_of: number | null;
  display_symbol: string | null;
  enabled: boolean;
}

function currency(row: CurrencyRow): OrganisationCurrency {
  return {
    code: row.code,
    name: row.name,
    decimalPlaces: Number(row.digits_after_decimal),
    ...(row.in_multiples_of !== null ? { inMultiplesOf: Number(row.in_multiples_of) } : {}),
    ...(row.display_symbol ? { displaySymbol: row.display_symbol } : {}),
    enabled: row.enabled
  };
}

/** Every currency, enabled or not, by code. */
export async function listCurrencies(tx: TxHandle): Promise<OrganisationCurrency[]> {
  const rows = await tx.query<CurrencyRow>(
    'SELECT code, name, digits_after_decimal, in_multiples_of, display_symbol, enabled FROM currency ORDER BY code'
  );
  return rows.map(currency);
}

/** One currency by ISO code, enabled or not. */
export async function findCurrency(tx: TxHandle, code: string): Promise<OrganisationCurrency | undefined> {
  const [row] = await tx.query<CurrencyRow>(
    'SELECT code, name, digits_after_decimal, in_multiples_of, display_symbol, enabled FROM currency WHERE code = $1',
    [code]
  );
  return row ? currency(row) : undefined;
}

/** The enabled currency codes, sorted. */
export async function enabledCurrencyCodes(tx: TxHandle): Promise<string[]> {
  const rows = await tx.query<{ code: string }>('SELECT code FROM currency WHERE enabled ORDER BY code');
  return rows.map((r) => r.code);
}

export const updateCurrencies = defineCommand({
  type: 'UPDATE_CURRENCY',
  permission: 'UPDATE_CURRENCY',
  resource: 'currencies',
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      currencies: z.array(z.string().trim().toUpperCase()).min(1)
    })
    .strict(),
  async handle({ tx, payload, tenant, audit }) {
    const wanted = [...new Set(payload.currencies)].sort();
    const known = new Set((await tx.query<{ code: string }>('SELECT code FROM currency WHERE code = ANY($1::text[])', [wanted])).map((r) => r.code));
    for (const code of wanted) {
      // [A] Fineract CurrencyNotFoundException; code unverified against D12.
      if (!known.has(code)) throw new EntityNotFoundError('error.msg.currency.currencyCode.invalid', `Currency with identifier ${code} does not exist`, code);
    }
    if (!wanted.includes(tenant.baseCurrency)) {
      throw new DomainRuleError('error.msg.currency.currencyCode.inUse', `Cannot remove currency ${tenant.baseCurrency} as it is in use`, tenant.baseCurrency);
    }

    const before = await enabledCurrencyCodes(tx);
    await tx.execute(
      'UPDATE currency SET enabled = (code = ANY($1::text[])) WHERE enabled IS DISTINCT FROM (code = ANY($1::text[]))',
      [wanted]
    );
    if (before.join() !== wanted.join()) audit({ entity: 'currency', before: { enabled: before }, after: { enabled: wanted } });
    // [A version] Fineract answers the enabled list; whether inside `changes` is unverified (D12).
    return { result: { changes: { currencies: wanted } }, entity: 'currency' };
  }
});
