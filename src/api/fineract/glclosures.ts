/**
 * Accounting closures (05-modules/accounting.md §6; Fineract [V] GLClosuresApiResource).
 *
 *   GET    /glclosures?officeId=         GLClosureData[], latest first
 *   GET    /glclosures/{id}?template=true
 *   POST   /glclosures                   { officeId, closingDate, comments, dateFormat, locale }
 *   PUT    /glclosures/{id}              { comments } (officeId and closingDate are accepted and ignored)
 *   DELETE /glclosures/{id}              the office's latest closure only
 *
 * Writes go through the command bus (src/kernel/accounting/closures.ts). Deleted closures are kept,
 * flagged, and not served. `createdByUsername` / `lastUpdatedByUsername` name the user, or the service
 * client as `SERVICE:<id>`; Fineract's user ids are not returned. [A]
 */

import type { Request } from 'express';
import { closureNotFound, readClosure, readClosures, type GlClosure } from '../../kernel/accounting/contract.js';
import { readOffices } from '../../kernel/organisation/contract.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { commandInput, idParam, queryFlag, queryId, tenantKeyOf } from './inputs.js';
import { officeData, type OfficeData } from './organisation.js';
import { fineractDate, type FineractDate } from './serializers.js';

export interface GlClosureData {
  id: number;
  officeId: number;
  officeName: string;
  closingDate: FineractDate;
  deleted: boolean;
  createdDate: FineractDate;
  lastUpdatedDate: FineractDate;
  createdByUsername: string;
  lastUpdatedByUsername: string;
  comments?: string;
  allowedOffices?: OfficeData[];
}

export function glClosureData(c: GlClosure): GlClosureData {
  return {
    id: c.id,
    officeId: c.officeId,
    officeName: c.officeName,
    closingDate: fineractDate(c.closingDate)!,
    deleted: c.deleted,
    createdDate: fineractDate(c.createdDate)!,
    lastUpdatedDate: fineractDate(c.lastUpdatedDate)!,
    createdByUsername: c.createdBy,
    lastUpdatedByUsername: c.lastUpdatedBy,
    ...(c.comments !== undefined ? { comments: c.comments } : {})
  };
}

const CLOSURE_FIELDS = ['officeId', 'closingDate', 'comments'] as const;
const closureIdOf = (req: Request) => idParam(req, 'glClosureId', (raw) => closureNotFound(raw));

export const GL_CLOSURE_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_GLCLOSURE' },
    handler: async (req, res) => {
      const closures = await readClosures(tenantKeyOf(req), queryId(req, 'GLClosure', 'officeId'));
      res.json(closures.map(glClosureData));
    }
  },
  {
    method: 'get',
    path: '/:glClosureId',
    access: { permission: 'READ_GLCLOSURE' },
    handler: async (req, res) => {
      const id = closureIdOf(req);
      const found = await readClosure(tenantKeyOf(req), id);
      if (!found) throw closureNotFound(id);
      const data = glClosureData(found);
      res.json(queryFlag(req, 'template') ? { ...data, allowedOffices: (await readOffices(tenantKeyOf(req))).map(officeData) } : data);
    }
  },
  commandRoute({
    method: 'post',
    path: '/',
    command: 'CREATE_GLCLOSURE',
    input: (req) => commandInput(req, { supported: CLOSURE_FIELDS, dates: ['closingDate'] })
  }),
  commandRoute({
    method: 'put',
    path: '/:glClosureId',
    command: 'UPDATE_GLCLOSURE',
    // Fineract takes every closure parameter here but changes only the comments.
    input: (req) => {
      const { comments } = commandInput(req, { supported: CLOSURE_FIELDS, dates: ['closingDate'] });
      return { glClosureId: closureIdOf(req), ...(comments !== undefined ? { comments } : {}) };
    }
  }),
  commandRoute({ method: 'delete', path: '/:glClosureId', command: 'DELETE_GLCLOSURE', input: (req) => ({ glClosureId: closureIdOf(req) }) })
];
