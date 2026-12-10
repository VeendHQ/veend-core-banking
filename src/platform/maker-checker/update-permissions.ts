/**
 * UPDATE_PERMISSION (Fineract `PUT /permissions`): which permissions need a checker (FR-PLT-06).
 *
 *   { "permissions": { "REPAYMENT_LOAN": true, "CREATE_CLIENT": false },
 *     "makerCheckerThresholds": { "REPAYMENT_LOAN": { "amount": 500000, "currency": "NGN" } } }
 *
 * - `permissions` is Fineract's body: true enables maker-checker for the code, false disables it. Only
 *   maker-checkable codes may be set: not READ_*, *_CHECKER or the special codes (403 domain rule, as
 *   Fineract's PermissionCantBeMakerCheckerableException). An unknown code is 404.
 * - `makerCheckerThresholds` [Extension]: amounts up to the threshold, in its currency, run without a
 *   checker; null removes it. Setting a threshold does not enable maker-checker by itself.
 * - `changes` lists what actually changed. UPDATE_PERMISSION is itself maker-checkable, so turning
 *   maker-checker off can be made to need a checker too.
 * [A version] Fineract's exact response for PUT /permissions is not verified against the pinned version (D12).
 */

import { z } from 'zod';
import { defineCommand } from '../commands/define.js';
import { DomainRuleError, EntityNotFoundError } from '../commands/errors.js';
import { currencyOf, Money } from '../money/index.js';

const knownCurrency = (code: string): boolean => {
  try {
    currencyOf(code);
    return true;
  } catch {
    return false;
  }
};

const threshold = z
  .object({
    amount: z.number().nonnegative().finite(),
    currency: z.string().regex(/^[A-Z]{3}$/).refine(knownCurrency, { message: 'Unknown currency' })
  })
  .strict()
  .refine((t) => !knownCurrency(t.currency) || Money.of(String(t.amount), t.currency).isRoundedToCurrency(), {
    message: 'The amount has more decimal places than the currency allows.',
    path: ['amount']
  });

export const updatePermissions = defineCommand({
  type: 'UPDATE_PERMISSION',
  permission: 'UPDATE_PERMISSION',
  resource: 'permission',
  idempotency: 'optional',
  schema: z
    .object({
      permissions: z.record(z.string(), z.boolean()).optional(),
      makerCheckerThresholds: z.record(z.string(), threshold.nullable()).optional()
    })
    .refine((v) => Object.keys(v.permissions ?? {}).length + Object.keys(v.makerCheckerThresholds ?? {}).length > 0, {
      message: 'The parameter `permissions` is mandatory.',
      path: ['permissions']
    }),
  async handle({ tx, payload, audit }) {
    const enable = payload.permissions ?? {};
    const thresholds = payload.makerCheckerThresholds ?? {};
    const codes = [...new Set([...Object.keys(enable), ...Object.keys(thresholds)])].sort();
    const catalogue = await tx.query<{ code: string; can_maker_checker: boolean }>(
      'SELECT code, can_maker_checker FROM permission WHERE code = ANY($1::text[])',
      [codes]
    );
    const eligible = new Map(catalogue.map((r) => [r.code, r.can_maker_checker]));
    for (const code of codes) {
      if (!eligible.has(code)) throw new EntityNotFoundError('error.msg.permission.code.invalid', `Permission with Code ${code} does not exist`, code);
      if (!eligible.get(code)) {
        throw new DomainRuleError('error.msg.permission.code.not.makercheckerable', `Permission with Code ${code} cannot be maker-checker enabled.`, code);
      }
    }

    const before = new Map(
      (
        await tx.query<{ permission_code: string; enabled: boolean; threshold_amount: string | null; threshold_currency: string | null }>(
          `SELECT permission_code, enabled, threshold_amount::text AS threshold_amount, threshold_currency
             FROM maker_checker_config WHERE permission_code = ANY($1::text[]) FOR UPDATE`,
          [codes]
        )
      ).map((r) => [r.permission_code, r])
    );

    const changedPermissions: Record<string, boolean> = {};
    const changedThresholds: Record<string, { amount: Money; currency: string } | null> = {};
    for (const code of codes) {
      const old = before.get(code);
      const oldState = {
        enabled: old?.enabled ?? false,
        threshold: old?.threshold_amount && old.threshold_currency ? Money.fromDb(old.threshold_amount, old.threshold_currency) : undefined
      };
      const enabled = code in enable ? enable[code] : oldState.enabled;
      let newThreshold = oldState.threshold;
      if (code in thresholds) {
        const t = thresholds[code];
        newThreshold = t ? Money.of(String(t.amount), t.currency) : undefined;
      }
      const thresholdChanged =
        (oldState.threshold === undefined) !== (newThreshold === undefined) ||
        (oldState.threshold !== undefined && newThreshold !== undefined && !(oldState.threshold.currency.code === newThreshold.currency.code && oldState.threshold.equals(newThreshold)));
      if (enabled === oldState.enabled && !thresholdChanged) continue;

      await tx.execute(
        `INSERT INTO maker_checker_config (permission_code, enabled, threshold_amount, threshold_currency, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (permission_code) DO UPDATE
           SET enabled = EXCLUDED.enabled, threshold_amount = EXCLUDED.threshold_amount,
               threshold_currency = EXCLUDED.threshold_currency, updated_at = now()`,
        [code, enabled, newThreshold?.toDb() ?? null, newThreshold?.currency.code ?? null]
      );
      const view = (state: { enabled: boolean; threshold?: Money }) => ({
        enabled: state.enabled,
        ...(state.threshold ? { threshold: { amount: state.threshold.toDb(), currency: state.threshold.currency.code } } : {})
      });
      audit({ entity: 'maker_checker_config', before: old ? view(oldState) : undefined, after: { permission: code, ...view({ enabled, threshold: newThreshold }) } });
      if (enabled !== oldState.enabled) changedPermissions[code] = enabled;
      if (thresholdChanged) changedThresholds[code] = newThreshold ? { amount: newThreshold, currency: newThreshold.currency.code } : null;
    }

    const changes: Record<string, unknown> = {};
    if (Object.keys(changedPermissions).length) changes.permissions = changedPermissions;
    if (Object.keys(changedThresholds).length) changes.makerCheckerThresholds = changedThresholds;
    return { result: { changes }, entity: 'maker_checker_config' };
  }
});
