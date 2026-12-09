/**
 * UPDATE_BUSINESS_DATE (FR-PLT-08, BR-PLT-05; Fineract `POST /businessdate`).
 *
 * - BUSINESS_DATE: moves the business date and sets the COB date to the day before (Fineract's COB-date
 *   adjustment, processing §5). Setting the current date again changes nothing.
 * - COB_DATE: moves the COB date alone; it must stay before the business date.
 * - Neither date ever moves backwards (stricter than Fineract, which allows it): refused with a 403
 *   domain rule. The database refuses it too (db/migrations/tenant/0005_business_date.sql).
 * - Because a move forward cannot be undone, the business date may go at most one day past today in the
 *   tenant's timezone, so a mistyped year cannot strand a tenant in the future. A platform administrator
 *   may go further (`POST /tenants/{key}/businessdate`, decided 2026-12-09); the command log records who.
 * - A change emits `business_date.changed`. When the business date jumps more than one day, the event
 *   lists the skipped COB dates; COB (P2) runs them in order (BR-PLT-05), which until then is a no-op.
 */

import { z } from 'zod';
import { defineCommand } from '../commands/define.js';
import { DomainRuleError } from '../commands/errors.js';
import { isPlatformAdmin, PLATFORM_ADMIN, type Principal } from '../iam/principal.js';
import { addDays, dateParts, daysBetween, isIsoDate, todayIn } from './dates.js';
import { readBusinessDates } from './store.js';

export const BUSINESS_DATE_TYPES = ['BUSINESS_DATE', 'COB_DATE'] as const;
export type BusinessDateType = (typeof BUSINESS_DATE_TYPES)[number];

/** How far past today (tenant timezone) the business date may be moved without a platform administrator. */
export const MAX_DAYS_AHEAD = 1;

/** A platform administrator acting on one tenant: may move its business date beyond tomorrow. */
export function canMoveBusinessDateFreely(principal: Principal): boolean {
  return principal.actorType === 'PLATFORM' && principal.permissions.includes(PLATFORM_ADMIN);
}

/**
 * The principal a platform administrator acts under on one tenant's business date: their own id (for
 * the command log), the tenant, and only the permission this needs.
 */
export function platformOverridePrincipal(admin: Principal, tenantKey: string): Principal {
  if (!isPlatformAdmin(admin)) throw new TypeError('Only a platform administrator can override the business date limit');
  return Object.freeze({
    tenantKey,
    actorType: 'PLATFORM',
    actorId: admin.actorId,
    permissions: Object.freeze(['UPDATE_BUSINESS_DATE', PLATFORM_ADMIN]),
    roles: [],
    ...(admin.via ? { via: admin.via } : {})
  });
}

/** More skipped dates than this are summarised by count in the event. */
const MAX_LISTED_SKIPPED = 366;

export const updateBusinessDate = defineCommand({
  type: 'UPDATE_BUSINESS_DATE',
  permission: 'UPDATE_BUSINESS_DATE',
  resource: 'businessdate',
  idempotency: 'optional',
  schema: z
    .object({
      type: z.enum(BUSINESS_DATE_TYPES),
      date: z.string().refine(isIsoDate, 'must be a YYYY-MM-DD date')
    })
    .strict(),
  async handle({ tx, payload, audit, emit, principal, tenant, submittedAt }) {
    const before = await readBusinessDates(tx, { forUpdate: true });
    const after = { ...before };

    if (payload.type === 'BUSINESS_DATE') {
      if (payload.date < before.business) {
        throw new DomainRuleError(
          'error.msg.businessdate.cannot.go.backwards',
          `The business date cannot move backwards from ${before.business} to ${payload.date}.`,
          before.business,
          payload.date
        );
      }
      const latest = addDays(todayIn(tenant.timezone, submittedAt), MAX_DAYS_AHEAD);
      if (payload.date > latest && payload.date !== before.business && !canMoveBusinessDateFreely(principal)) {
        throw new DomainRuleError(
          'error.msg.businessdate.too.far.ahead',
          `The business date can be moved at most to ${latest} (one day after today); a later date needs a platform administrator.`,
          payload.date,
          latest
        );
      }
      after.business = payload.date;
      after.cob = addDays(payload.date, -1);
    } else {
      if (payload.date < before.cob) {
        throw new DomainRuleError(
          'error.msg.cobdate.cannot.go.backwards',
          `The COB date cannot move backwards from ${before.cob} to ${payload.date}.`,
          before.cob,
          payload.date
        );
      }
      if (payload.date >= before.business) {
        throw new DomainRuleError(
          'error.msg.cobdate.not.before.businessdate',
          `The COB date must be before the business date ${before.business}.`,
          payload.date,
          before.business
        );
      }
      after.cob = payload.date;
    }

    const changes: Record<string, unknown> = {};
    if (after.business !== before.business) {
      await tx.execute("UPDATE business_date SET date = $1 WHERE type = 'BUSINESS'", [after.business]);
      changes.businessDate = dateParts(after.business);
    }
    if (after.cob !== before.cob) {
      await tx.execute("UPDATE business_date SET date = $1 WHERE type = 'COB'", [after.cob]);
      changes.cobDate = dateParts(after.cob);
    }

    if (Object.keys(changes).length > 0) {
      audit({ entity: 'business_date', before, after });
      // COB dates between the old and new COB date that no COB has run for yet (old COB date excluded).
      const skipped = Math.max(0, daysBetween(before.cob, after.cob) - 1);
      emit({
        type: 'business_date.changed',
        data: {
          businessDate: { from: before.business, to: after.business },
          cobDate: { from: before.cob, to: after.cob },
          skippedCobDates:
            skipped <= MAX_LISTED_SKIPPED ? Array.from({ length: skipped }, (_, i) => addDays(before.cob, i + 1)) : undefined,
          skippedCobDateCount: skipped
        }
      });
    }
    return { result: { changes }, entity: 'business_date' };
  }
});
