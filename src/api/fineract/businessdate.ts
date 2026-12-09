/**
 * `/businessdate` (Fineract [V] `BusinessDateApiResource`; platform-core §6, FR-PLT-08).
 *
 *   GET  /businessdate          both dates: [{ description, type, date: [y, m, d] }]
 *   GET  /businessdate/{type}   one of them (BUSINESS_DATE or COB_DATE)
 *   POST /businessdate          { type, date, dateFormat, locale } → UPDATE_BUSINESS_DATE on the command bus
 *
 * [A version] Fineract's exact response for POST (we answer a CommandProcessingResult whose `changes`
 * hold the moved dates) and for an unknown type are not verified against the pinned version (D12).
 */

import type { Request } from 'express';
import '../../platform/business-date/register.js';
import { BUSINESS_DATE_TYPES, type BusinessDateType } from '../../platform/business-date/command.js';
import { readBusinessDates, type BusinessDates } from '../../platform/business-date/store.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { notFound, unAuthenticated } from './errors.js';
import { fineractDate, type FineractDate } from './serializers.js';
import { FineractRequest } from './validation.js';

export interface BusinessDateData {
  description: string;
  type: BusinessDateType;
  date: FineractDate;
}

const DESCRIPTIONS: Record<BusinessDateType, string> = {
  BUSINESS_DATE: 'Business Date',
  COB_DATE: 'Close of Business Date'
};

export function businessDateData(type: BusinessDateType, dates: BusinessDates): BusinessDateData {
  return { description: DESCRIPTIONS[type], type, date: fineractDate(type === 'BUSINESS_DATE' ? dates.business : dates.cob)! };
}

async function datesFor(req: Request): Promise<BusinessDates> {
  const tenantKey = req.principal?.tenantKey;
  if (!tenantKey) throw unAuthenticated();
  return withTenantTx(tenantKey, (tx) => readBusinessDates(tx));
}

/** Read the Fineract body into the command input: `date` with `dateFormat` and `locale`, as Fineract does. */
export function businessDateInput(req: Request): unknown {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const request = new FineractRequest(body);
  request.parameter('businessdate', 'type').notBlank().isOneOfTheseValues(...BUSINESS_DATE_TYPES);
  request.parameter('businessdate', 'date').notBlank();
  const date = request.date('date');
  request.throwIfErrors();
  return { type: body.type, date };
}

export const BUSINESS_DATE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_BUSINESS_DATE' },
    handler: async (req, res) => {
      const dates = await datesFor(req);
      res.json(BUSINESS_DATE_TYPES.map((type) => businessDateData(type, dates)));
    }
  },
  {
    method: 'get',
    path: '/:type',
    access: { permission: 'READ_BUSINESS_DATE' },
    handler: async (req, res) => {
      const type = req.params.type as BusinessDateType;
      if (!BUSINESS_DATE_TYPES.includes(type)) {
        throw notFound('error.msg.businessdate.type.not.found', `Business date with type \`${req.params.type}\` is not found.`, req.params.type);
      }
      res.json(businessDateData(type, await datesFor(req)));
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'UPDATE_BUSINESS_DATE', input: businessDateInput })
];
