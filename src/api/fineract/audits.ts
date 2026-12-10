/**
 * `/audits` (Fineract [V] `AuditsApiResource`; platform-core §6, FR-PLT-07): the command log, read-only.
 *
 *   GET /audits                  AuditData[], or { totalFilteredRecords, pageItems } with ?paged=true
 *   GET /audits/searchtemplate   { appUsers, actionNames, entityNames, processingResults }
 *   GET /audits/{auditId}        AuditData, plus the entity before/after diffs [Extension]
 *
 * Filters: actionName, entityName, resourceId, makerId, makerDateTimeFrom/To, checkerId,
 * checkerDateTimeFrom/To, processingResult (Fineract's id: 1 processed, 2 awaiting approval, 3 rejected,
 * 5 error, 6 expired [Extension]), clientId. Paging: offset, limit, orderBy, sortOrder (default newest
 * first). Date-times are `yyyy-MM-dd[ HH:mm:ss]` in the tenant's timezone, or ISO-8601 with an offset.
 *
 * - Needs READ_AUDIT (AUDITOR and every ALL_FUNCTIONS_READ holder).
 * - `commandAsJson` is the command's input as recorded, with secrets (password hashes) redacted.
 * - Fineract returns every match when not paged; we return at most `limit` (default 200, at most 1000)
 *   either way, so a busy tenant's log cannot be pulled in one request.
 * - Not yet: the office, group, loan and savings filters and the matching AuditData fields (with those
 *   modules); `url`.
 * [A version] Fineract's date-time format for `madeOnDate`/`checkedOnDate` is not verified (D12).
 */

import type { Request } from 'express';
import { canonicalJson } from '../../platform/commands/canonical.js';
import { instantIn } from '../../platform/business-date/dates.js';
import {
  AUDIT_ORDER_BY,
  auditNames,
  findAudit,
  listAudits,
  PROCESSING_RESULTS,
  processingResultOf,
  type AuditEntry,
  type AuditFilter,
  type AuditOrderBy,
  type EntityChangeRecord
} from '../../platform/audit/store.js';
import { redactSecrets } from '../../platform/iam/passwords.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { notFound, parameterErrorWithValue, validationErrors, type ApiParameterError } from './errors.js';
import { idParam, queryEnum, queryFlag, queryId, queryText, tenantKeyOf } from './inputs.js';
import { userLookups } from './users.js';

export interface AuditData {
  id: number;
  actionName: string;
  entityName: string;
  resourceId?: number;
  maker: string;
  madeOnDate: string;
  checker?: string;
  checkedOnDate?: string;
  processingResult: string;
  commandAsJson: string;
  clientId?: number;
  /** [Extension] the tenant's business date when the command ran. */
  businessDate?: string;
  /** [Extension] on a maker-checker decision: the audit id of the command it decided. */
  heldAuditId?: number;
}

export interface AuditDetailData extends AuditData {
  /** [Extension] the entity before/after states the command recorded. */
  changes: EntityChangeRecord[];
  /** [Extension] the error a failed or refused command answered with. */
  error?: unknown;
}

export function auditData(e: AuditEntry): AuditData {
  return {
    id: e.id,
    actionName: e.actionName,
    entityName: e.entityName,
    ...(e.resourceId !== undefined ? { resourceId: e.resourceId } : {}),
    maker: e.maker,
    madeOnDate: e.madeOn.toISOString(),
    ...(e.checker ? { checker: e.checker } : {}),
    ...(e.checkedOn ? { checkedOnDate: e.checkedOn.toISOString() } : {}),
    processingResult: processingResultOf(e.status),
    commandAsJson: canonicalJson(redactSecrets(e.payload)),
    ...(e.entity === 'client' && e.resourceId !== undefined ? { clientId: e.resourceId } : {}),
    ...(e.businessDate ? { businessDate: e.businessDate } : {}),
    ...(e.heldCommandId ? { heldAuditId: e.heldCommandId } : {})
  };
}

const auditNotFound = (id: string | number) => notFound('error.msg.audit.id.invalid', `Audit with identifier ${id} does not exist`, id);

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;

function auditFilter(req: Request): AuditFilter {
  const timeZone = req.tenant?.timezone ?? 'UTC';
  const errors: ApiParameterError[] = [];
  const when = (name: string): Date | undefined => {
    const raw = queryText(req, name);
    if (raw === undefined) return undefined;
    const at = instantIn(timeZone, raw);
    if (!at) {
      errors.push(
        parameterErrorWithValue(`validation.msg.audit.${name}.invalid.date.time`, `The parameter \`${name}\` must be a date and time as yyyy-MM-dd HH:mm:ss.`, name, raw)
      );
    }
    return at;
  };
  let statuses: AuditFilter['statuses'];
  const result = queryText(req, 'processingResult');
  if (result !== undefined) {
    const match = PROCESSING_RESULTS.find((r) => String(r.id) === result);
    if (!match) {
      errors.push(
        parameterErrorWithValue(
          'validation.msg.audit.processingResult.is.not.one.of.expected.enumerations',
          `The parameter \`processingResult\` must be one of [ ${PROCESSING_RESULTS.map((r) => r.id).join(', ')} ] .`,
          'processingResult',
          result,
          PROCESSING_RESULTS.map((r) => r.id)
        )
      );
    } else {
      statuses = match.statuses;
    }
  }
  const filter: AuditFilter = {
    actionName: queryText(req, 'actionName')?.toUpperCase(),
    entityName: queryText(req, 'entityName')?.toUpperCase(),
    resourceId: queryId(req, 'audit', 'resourceId'),
    makerId: queryText(req, 'makerId'),
    makerFrom: when('makerDateTimeFrom'),
    makerTo: when('makerDateTimeTo'),
    checkerId: queryText(req, 'checkerId'),
    checkerFrom: when('checkerDateTimeFrom'),
    checkerTo: when('checkerDateTimeTo'),
    statuses,
    clientId: queryId(req, 'audit', 'clientId')
  };
  if (errors.length) throw validationErrors(errors);
  return filter;
}

function nonNegative(req: Request, name: string, fallback: number, max?: number): number {
  const raw = queryText(req, name);
  if (raw === undefined) return fallback;
  if (!/^\d{1,9}$/.test(raw) || (max !== undefined && (Number(raw) < 1 || Number(raw) > max))) {
    throw validationErrors([
      parameterErrorWithValue(
        `validation.msg.audit.${name}.invalid`,
        max !== undefined ? `The parameter \`${name}\` must be between 1 and ${max}.` : `The parameter \`${name}\` must be zero or more.`,
        name,
        raw
      )
    ]);
  }
  return Number(raw);
}

export const AUDIT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_AUDIT' },
    handler: async (req, res) => {
      const filter = auditFilter(req);
      const page = {
        offset: nonNegative(req, 'offset', 0),
        limit: nonNegative(req, 'limit', DEFAULT_LIMIT, MAX_LIMIT),
        orderBy: queryEnum(req, 'audit', 'orderBy', Object.keys(AUDIT_ORDER_BY) as AuditOrderBy[]) ?? 'id',
        sortOrder: queryEnum(req, 'audit', 'sortOrder', ['ASC', 'DESC'] as const) ?? 'DESC'
      };
      const { total, entries } = await withTenantTx(tenantKeyOf(req), (tx) => listAudits(tx, filter, page));
      const items = entries.map(auditData);
      res.json(queryFlag(req, 'paged') ? { totalFilteredRecords: total, pageItems: items } : items);
    }
  },
  {
    method: 'get',
    path: '/searchtemplate',
    access: { permission: 'READ_AUDIT' },
    handler: async (req, res) => {
      const tenantKey = tenantKeyOf(req);
      const [names, appUsers] = await Promise.all([withTenantTx(tenantKey, auditNames), userLookups(tenantKey)]);
      res.json({
        appUsers,
        actionNames: names.actionNames,
        entityNames: names.entityNames,
        processingResults: PROCESSING_RESULTS.map((r) => ({ id: r.id, code: r.code, value: r.value }))
      });
    }
  },
  {
    method: 'get',
    path: '/:auditId',
    access: { permission: 'READ_AUDIT' },
    handler: async (req, res) => {
      const id = idParam(req, 'auditId', auditNotFound);
      const found = await withTenantTx(tenantKeyOf(req), (tx) => findAudit(tx, id));
      if (!found) throw auditNotFound(id);
      const body: AuditDetailData = {
        ...auditData(found),
        changes: found.changes.map((c) => redactSecrets(c) as EntityChangeRecord),
        ...(found.error ? { error: found.error } : {})
      };
      res.json(body);
    }
  }
];
