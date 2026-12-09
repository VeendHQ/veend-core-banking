/**
 * Test commands for the command bus suites: a `widget` table in the tenant schema, a create command
 * (optional key) and a money-moving pay command (required key, amount, derived key fields).
 */

import { z } from 'zod';
import pg from 'pg';
import { CommandRegistry, defineCommand } from '../../../src/platform/commands/index.js';
import type { Principal } from '../../../src/platform/iam/principal.js';
import { Money } from '../../../src/platform/money/index.js';

export interface Probe {
  /** Handler runs, committed or not. */
  runs: number;
  /** When set, handlers wait for it after `entered` resolves. */
  gate?: Promise<void>;
  entered?: () => void;
}

export function widgetRegistry(probe: Probe): CommandRegistry {
  const createWidget = defineCommand({
    type: 'CREATE_WIDGET',
    permission: 'CREATE_CLIENT',
    resource: 'widget',
    idempotency: 'optional',
    schema: z.object({ name: z.string().min(1), fail: z.boolean().optional() }).strict(),
    async handle({ tx, payload, audit, emit }) {
      probe.runs += 1;
      probe.entered?.();
      if (probe.gate) await probe.gate;
      const [row] = await tx.query<{ id: string }>('INSERT INTO widget (name) VALUES ($1) RETURNING id', [payload.name]);
      const id = Number(row.id);
      audit({ entity: 'widget', entityId: id, after: { name: payload.name } });
      emit({ type: 'widget.created', aggregate: { type: 'widget', id }, data: { widgetId: id, name: payload.name } });
      if (payload.fail) {
        const err = Object.assign(new Error('refused'), {
          name: 'FineractApiError',
          status: 403,
          body: {
            userMessageGlobalisationCode: 'validation.msg.domain.rule.violation',
            defaultUserMessage: 'Errors contain reason for domain rule violation.',
            errors: [{ userMessageGlobalisationCode: 'error.msg.widget.refused', defaultUserMessage: 'Widget refused.' }]
          }
        });
        throw err;
      }
      return { result: { resourceId: id, changes: { name: payload.name } }, entity: 'widget', entityId: id };
    }
  });

  const payWidget = defineCommand({
    type: 'PAY_WIDGET',
    permission: 'REPAYMENT_LOAN',
    resource: 'widget',
    idempotency: 'required',
    schema: z.object({ widget: z.string(), amount: z.number().positive(), currency: z.string().default('NGN'), note: z.string().optional() }),
    deriveKey: (p) => ({ widget: p.widget, amount: p.amount, currency: p.currency }),
    amountOf: (p) => Money.of(String(p.amount), p.currency),
    async handle({ tx, payload }) {
      probe.runs += 1;
      const [row] = await tx.query<{ id: string }>('INSERT INTO widget (name, amount) VALUES ($1, $2) RETURNING id', [
        payload.widget,
        Money.of(String(payload.amount), payload.currency).toDb()
      ]);
      return { result: { resourceId: Number(row.id) }, entity: 'widget', entityId: Number(row.id) };
    }
  });

  return new CommandRegistry().register(createWidget, payWidget);
}

export async function createWidgetTable(pool: pg.Pool, schema = 't_alpha'): Promise<void> {
  await pool.query(`CREATE TABLE ${schema}.widget (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, amount NUMERIC(19,6))`);
}

export function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    tenantKey: 'alpha',
    actorType: 'SERVICE',
    actorId: 'svc',
    permissions: ['ALL_FUNCTIONS'],
    roles: [],
    via: 'BEARER',
    ...overrides
  };
}
