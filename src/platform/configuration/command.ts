/**
 * UPDATE_CONFIGURATION (Fineract `PUT /configurations/{configId}`): turns a setting on or off and sets its
 * value. Settings are seeded by migrations; this changes them, never adds or removes them.
 *
 * - A trap-door setting, once enabled, cannot be disabled (Fineract `GlobalConfigurationProperty`).
 * - Values are checked per setting: `max-backdate-days`, `reversal-window-days`, `penalty-wait-period` and
 *   `grace-on-penalty-posting` take a whole number of days from 0 to 3650.
 */

import { z } from 'zod';
import { defineCommand } from '../commands/define.js';
import { DomainRuleError, EntityNotFoundError } from '../commands/errors.js';
import { CONFIGURATION, findConfiguration, type Configuration } from './store.js';

/** The values each setting accepts; settings not listed take any whole number. */
const VALUE_RANGE: Readonly<Record<string, { min: number; max: number }>> = {
  [CONFIGURATION.MAX_BACKDATE_DAYS]: { min: 0, max: 3650 },
  [CONFIGURATION.REVERSAL_WINDOW_DAYS]: { min: 0, max: 3650 },
  [CONFIGURATION.PENALTY_WAIT_PERIOD]: { min: 0, max: 3650 },
  [CONFIGURATION.GRACE_ON_PENALTY_POSTING]: { min: 0, max: 3650 }
};

export const configurationNotFound = (id: number | string) =>
  new EntityNotFoundError('error.msg.configuration.id.invalid', `Configuration with identifier ${id} does not exist`, id);

export const updateConfiguration = defineCommand({
  type: 'UPDATE_CONFIGURATION',
  permission: 'UPDATE_CONFIGURATION',
  resource: 'globalConfiguration',
  idempotency: 'optional',
  schema: z
    .object({
      configId: z.number().int().positive(),
      enabled: z.boolean().optional(),
      value: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish(),
      dateValue: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
      stringValue: z.string().max(1000).nullish()
    })
    .strict(),
  async handle({ tx, payload: p, audit }) {
    const before = await findConfiguration(tx, { id: p.configId }, { lock: true });
    if (!before) throw configurationNotFound(p.configId);
    const after: Configuration = { ...before };
    if (p.enabled !== undefined) {
      if (before.trapDoor && before.enabled && !p.enabled) {
        // [A version] Fineract's GlobalConfigurationPropertyException for a trap door.
        throw new DomainRuleError('error.msg.configuration.trapdoor', `Configuration ${before.name} cannot be disabled once enabled.`, before.name);
      }
      after.enabled = p.enabled;
    }
    if (p.value !== undefined) {
      const range = VALUE_RANGE[before.name];
      if (p.value !== null && range && (p.value < range.min || p.value > range.max)) {
        throw new DomainRuleError(
          'validation.msg.globalConfiguration.value.out.of.range', // [Extension]
          `The value of ${before.name} must be from ${range.min} to ${range.max}.`,
          p.value
        );
      }
      if (p.value === null) delete after.value;
      else after.value = p.value;
    }
    if (p.dateValue !== undefined) {
      if (p.dateValue === null) delete after.dateValue;
      else after.dateValue = p.dateValue;
    }
    if (p.stringValue !== undefined) {
      if (p.stringValue === null) delete after.stringValue;
      else after.stringValue = p.stringValue;
    }
    const changes: Record<string, unknown> = {};
    if (after.enabled !== before.enabled) changes.enabled = after.enabled;
    if (after.value !== before.value) changes.value = after.value ?? null;
    if (after.dateValue !== before.dateValue) changes.dateValue = after.dateValue ?? null;
    if (after.stringValue !== before.stringValue) changes.stringValue = after.stringValue ?? null;
    if (Object.keys(changes).length > 0) {
      await tx.execute('UPDATE configuration SET enabled = $2, value = $3, date_value = $4, string_value = $5, updated_at = now() WHERE id = $1', [
        before.id,
        after.enabled,
        after.value ?? null,
        after.dateValue ?? null,
        after.stringValue ?? null
      ]);
      audit({ entity: 'configuration', entityId: before.id, before: { ...before }, after: { ...after } });
    }
    return { result: { resourceId: before.id, ...(Object.keys(changes).length > 0 ? { changes } : {}) }, entity: 'configuration', entityId: before.id };
  }
});
