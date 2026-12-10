/**
 * `/clients` and `/search` (Clients §6; Fineract [V] ClientsApiResource, SearchApiResource). The compat
 * calls veend-tenant makes (D2.2):
 *
 *   C1 GET  /search?query={phone}&resource=clients,clientIdentifiers,groups&exactMatch=false
 *   C2 POST /clients  { officeId, firstname, lastname, mobileNo, active, activationDate, legalFormId,
 *                       datatables: [{ registeredTableName: 'userdata', data: { email } }], dateFormat, locale }
 *   C3 GET  /clients/{id}
 *   C4 PUT  /clients/{id} { mobileNo, firstname, lastname }
 *
 * plus the list, `/clients/external-id/{externalId}` [A version], the lifecycle transitions
 * (`POST /clients/{id}?command=activate|close|reject|withdraw|reactivate|undoRejection|undoWithdrawal|
 * assignStaff|unassignStaff`) and `/clients/{id}/accounts`.
 *
 * [Extension] `bvn` and `nin` on create and update (sealed here, before any command or log sees them);
 * `?strictCreate=true` for OAuth2 callers; `?bvn=` and `?mobileNo=` on the list; `deduplicated` on a
 * create that found an existing client; `bvn`/`nin` on GET one for READ_CLIENT_PII callers.
 * A body that changes `bvn` or `nin` must carry nothing else: it runs UPDATE_CLIENTIDENTIFIER, which a
 * tenant can put under maker-checker on its own (FR-CLI-04).
 * Not served yet: identifiers, family members, documents, images and charges sub-resources, the client
 * summary (FR-CLI-08, needs loans), the risk profile, KYC tier and corporate details (FR-CLI-09..11).
 */

import type { Request } from 'express';
import {
  CLIENT_ORDER_BY,
  CLIENT_STATUS_FILTERS,
  normaliseMobileNo,
  readClient,
  readClientByExternalId,
  readClientIdentity,
  readClients,
  readClientSearch,
  type Client,
  type ClientIdentity,
  type ClientStatus,
  type LegalForm
} from '../../kernel/clients/contract.js';
import { commandBus } from '../../platform/commands/bus.js';
import { piiLookupHashes, sealPii, type PiiField } from '../../platform/pii/index.js';
import type { RouteSpec } from './access.js';
import { commandDispatchRoute, commandRoute, sendCommandOutcome } from './commands.js';
import { IDEMPOTENCY_KEY_HEADER } from './error-handler.js';
import { notFound, parameterError, unAuthenticated, validationErrors } from './errors.js';
import { datatablesInput, strictRequested } from './datatables.js';
import { commandInput, idParam, queryEnum, queryFlag, queryId, queryText, tenantKeyOf } from './inputs.js';
import { enumOption, fineractDate, type EnumOption, type FineractDate } from './serializers.js';

// ---------------------------------------------------------------------------------------------
// Shapes

const STATUS: Record<ClientStatus, EnumOption> = {
  100: enumOption(100, 'clientStatusType.pending', 'Pending'),
  300: enumOption(300, 'clientStatusType.active', 'Active'),
  600: enumOption(600, 'clientStatusType.closed', 'Closed'),
  700: enumOption(700, 'clientStatusType.rejected', 'Rejected'),
  800: enumOption(800, 'clientStatusType.withdraw', 'Withdrawn')
};

const LEGAL_FORM: Record<LegalForm, EnumOption> = {
  1: enumOption(1, 'legalFormType.person', 'PERSON'),
  2: enumOption(2, 'legalFormType.entity', 'ENTITY')
};

export interface ClientTimeline {
  submittedOnDate: FineractDate;
  submittedByUsername?: string;
  activatedOnDate?: FineractDate;
  activatedByUsername?: string;
  closedOnDate?: FineractDate;
  closedByUsername?: string;
}

export interface ClientData {
  id: number;
  accountNo: string;
  externalId?: string;
  status: EnumOption;
  active: boolean;
  activationDate?: FineractDate;
  firstname?: string;
  middlename?: string;
  lastname?: string;
  fullname?: string;
  displayName: string;
  mobileNo?: string;
  emailAddress?: string;
  dateOfBirth?: FineractDate;
  isStaff: boolean;
  officeId: number;
  officeName: string;
  staffId?: number;
  staffName?: string;
  timeline: ClientTimeline;
  legalForm: EnumOption;
  /** [Extension] READ_CLIENT_PII callers only. */
  bvn?: string;
  /** [Extension] READ_CLIENT_PII callers only. */
  nin?: string;
}

export function clientData(c: Client, identity?: ClientIdentity): ClientData {
  const opt = <K extends string, V>(key: K, value: V | undefined) => (value === undefined ? {} : ({ [key]: value } as Record<K, V>));
  return {
    id: c.id,
    accountNo: c.accountNo,
    ...opt('externalId', c.externalId),
    status: STATUS[c.status],
    active: c.status === 300,
    ...opt('activationDate', c.status === 300 && c.activationDate ? fineractDate(c.activationDate) : undefined),
    ...opt('firstname', c.firstname),
    ...opt('middlename', c.middlename),
    ...opt('lastname', c.lastname),
    ...opt('fullname', c.fullname),
    displayName: c.displayName,
    ...opt('mobileNo', c.mobileNo),
    ...opt('emailAddress', c.emailAddress),
    ...opt('dateOfBirth', c.dateOfBirth ? fineractDate(c.dateOfBirth) : undefined),
    isStaff: false,
    officeId: c.officeId,
    officeName: c.officeName,
    ...opt('staffId', c.staffId),
    ...opt('staffName', c.staffName),
    timeline: {
      submittedOnDate: fineractDate(c.submittedOn)!,
      ...opt('submittedByUsername', c.submittedBy),
      ...opt('activatedOnDate', c.activationDate ? fineractDate(c.activationDate) : undefined),
      ...opt('activatedByUsername', c.activationDate ? c.activatedBy : undefined),
      ...opt('closedOnDate', c.status === 600 && c.closedOn ? fineractDate(c.closedOn) : undefined),
      ...opt('closedByUsername', c.status === 600 ? c.closedBy : undefined)
    },
    legalForm: LEGAL_FORM[c.legalForm],
    ...opt('bvn', identity?.bvn),
    ...opt('nin', identity?.nin)
  };
}

export interface SearchData {
  entityId: number;
  entityAccountNo: string;
  entityExternalId?: string;
  entityName: string;
  entityType: 'CLIENT';
  parentId: number;
  parentName: string;
  entityMobileNo?: string;
  entityStatus: EnumOption;
}

export function searchData(c: Client): SearchData {
  return {
    entityId: c.id,
    entityAccountNo: c.accountNo,
    ...(c.externalId ? { entityExternalId: c.externalId } : {}),
    entityName: c.displayName,
    entityType: 'CLIENT',
    parentId: c.officeId,
    parentName: c.officeName,
    ...(c.mobileNo ? { entityMobileNo: c.mobileNo } : {}),
    entityStatus: STATUS[c.status]
  };
}

// ---------------------------------------------------------------------------------------------
// Request readers

const clientNotFound = (id: string | number) => notFound('error.msg.client.id.invalid', `Client with identifier ${id} does not exist`, id);
const clientId = (req: Request) => idParam(req, 'clientId', clientNotFound);

const IDENTITY_FIELDS: readonly PiiField[] = ['bvn', 'nin'];

/** A BVN or NIN from a body or query: 11 digits (FR-CLI-02), else a 400 naming the parameter. */
function identityNumber(field: PiiField, value: unknown): string {
  const digits = typeof value === 'string' || typeof value === 'number' ? String(value).replace(/[\s-]/g, '') : '';
  if (!/^\d{11}$/.test(digits)) {
    throw validationErrors([
      // [A] Our code: Fineract has no BVN field.
      parameterError(`validation.msg.client.${field}.invalid.format`, `The parameter \`${field}\` must be 11 digits.`, field)
    ]);
  }
  return digits;
}

/** Replace `bvn`/`nin` in a command input by their sealed form; null stays null (removes the value). */
function sealIdentity(tenantKey: string, input: Record<string, unknown>): Record<string, unknown> {
  const out = { ...input };
  for (const field of IDENTITY_FIELDS) {
    if (!(field in out)) continue;
    const value = out[field];
    out[field] = value === null || value === '' ? null : sealPii(tenantKey, field, identityNumber(field, value));
  }
  return out;
}

const CREATE_FIELDS = [
  'officeId',
  'legalFormId',
  'firstname',
  'middlename',
  'lastname',
  'fullname',
  'mobileNo',
  'emailAddress',
  'externalId',
  'dateOfBirth',
  'staffId',
  'active',
  'activationDate',
  'submittedOnDate',
  'datatables',
  'bvn',
  'nin'
];
const UPDATE_FIELDS = [
  'legalFormId',
  'firstname',
  'middlename',
  'lastname',
  'fullname',
  'mobileNo',
  'emailAddress',
  'externalId',
  'dateOfBirth',
  'staffId',
  'datatables'
];

async function createInput(req: Request): Promise<unknown> {
  const tenantKey = tenantKeyOf(req);
  const input = commandInput(req, { supported: CREATE_FIELDS, dates: ['activationDate', 'submittedOnDate', 'dateOfBirth'] });
  // [Extension] Only OAuth2 callers may ask for a 409 instead of the existing client (BR-CLI-02).
  if (queryFlag(req, 'strictCreate') && req.principal?.via === 'BEARER') input.strictCreate = true;
  await withDatatables(req, input);
  return sealIdentity(tenantKey, input);
}

/** The `datatables` array read against its definitions; `?strict=true` from OAuth2 callers (BR-EXT-01). */
async function withDatatables(req: Request, input: Record<string, unknown>): Promise<void> {
  if ('datatables' in input) input.datatables = await datatablesInput(req, input.datatables);
  if (strictRequested(req)) input.strict = true;
}

function bodyKeys(req: Request): string[] {
  const body = req.body as unknown;
  return body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body).filter((k) => k !== 'dateFormat' && k !== 'locale') : [];
}

// ---------------------------------------------------------------------------------------------
// Routes

function listQuery(req: Request) {
  const tenantKey = tenantKeyOf(req);
  const int = (name: string): number | undefined => {
    const v = queryText(req, name);
    if (v === undefined) return undefined;
    if (!/^\d{1,9}$/.test(v)) {
      throw validationErrors([parameterError(`validation.msg.client.${name}.not.zero.or.greater`, `The parameter \`${name}\` must be a whole number.`, name, v)]);
    }
    return Number(v);
  };
  const mobile = queryText(req, 'mobileNo');
  const bvn = queryText(req, 'bvn');
  const mobileNo = mobile === undefined ? undefined : normaliseMobileNo(mobile);
  if (mobile !== undefined && !mobileNo) {
    throw validationErrors([parameterError('validation.msg.client.mobileNo.invalid.format', 'The parameter `mobileNo` must be a mobile number.', 'mobileNo')]);
  }
  return {
    tenantKey,
    query: {
      officeId: queryId(req, 'client', 'officeId'),
      externalId: queryText(req, 'externalId'),
      displayName: queryText(req, 'displayName'),
      status: queryEnum(req, 'client', 'status', CLIENT_STATUS_FILTERS),
      orderBy: queryEnum(req, 'client', 'orderBy', CLIENT_ORDER_BY),
      sortOrder: queryEnum(req, 'client', 'sortOrder', ['ASC', 'DESC'] as const),
      offset: int('offset'),
      limit: int('limit'),
      ...(mobileNo ? { mobileNo } : {}),
      ...(bvn !== undefined ? { bvnHashes: piiLookupHashes(tenantKey, 'bvn', identityNumber('bvn', bvn)) } : {})
    }
  };
}

const transitionInput = (dateParam: string, extra: string[] = []) => (req: Request) =>
  commandInput(req, { supported: [dateParam, ...extra], dates: [dateParam], extra: { clientId: clientId(req) } });
const staffInput = (req: Request) => commandInput(req, { supported: ['staffId'], extra: { clientId: clientId(req) } });

export const CLIENT_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_CLIENT' },
    handler: async (req, res) => {
      const { tenantKey, query } = listQuery(req);
      const page = await readClients(tenantKey, query);
      res.json({ totalFilteredRecords: page.totalFilteredRecords, pageItems: page.pageItems.map((c) => clientData(c)) });
    }
  },
  {
    method: 'get',
    path: '/external-id/:externalId',
    access: { permission: 'READ_CLIENT' },
    handler: async (req, res) => {
      const externalId = req.params.externalId;
      const found = await readClientByExternalId(tenantKeyOf(req), externalId);
      if (!found) throw notFound('error.msg.client.external.id.invalid', `Client with external id ${externalId} does not exist`, externalId);
      res.json(clientData(found));
    }
  },
  {
    method: 'get',
    path: '/:clientId',
    access: { permission: 'READ_CLIENT' },
    handler: async (req, res) => {
      const id = clientId(req);
      const found = await readClient(tenantKeyOf(req), id);
      if (!found) throw clientNotFound(id);
      const principal = req.principal as NonNullable<Request['principal']> & { tenantKey: string };
      const identity = found.hasBvn || found.hasNin ? await readClientIdentity(principal, id) : undefined;
      res.json(clientData(found, identity));
    }
  },
  {
    method: 'get',
    path: '/:clientId/accounts',
    access: { permission: 'READ_CLIENT' },
    handler: async (req, res) => {
      const id = clientId(req);
      if (!(await readClient(tenantKeyOf(req), id))) throw clientNotFound(id);
      // Fineract leaves out empty account lists; loans (P2) and savings (P4) fill them in.
      res.json({});
    }
  },
  commandRoute({ method: 'post', path: '/', command: 'CREATE_CLIENT', input: createInput }),
  {
    // C4, and identity changes on their own (UPDATE_CLIENTIDENTIFIER). The bus checks each command's permission.
    method: 'put',
    path: '/:clientId',
    access: 'authenticated',
    handler: async (req, res) => {
      if (!req.principal) throw unAuthenticated();
      const tenantKey = tenantKeyOf(req);
      const id = clientId(req);
      const keys = bodyKeys(req);
      const identity = keys.filter((k) => (IDENTITY_FIELDS as readonly string[]).includes(k));
      let command: string;
      let input: Record<string, unknown>;
      if (identity.length > 0) {
        const others = keys.filter((k) => !identity.includes(k));
        if (others.length > 0) {
          throw validationErrors(
            others.map((k) =>
              parameterError(
                'validation.msg.client.identity.update.must.be.alone',
                `\`${k}\` cannot change in the same request as ${identity.map((f) => `\`${f}\``).join(' and ')}: send identity changes on their own.`,
                k
              )
            )
          );
        }
        command = 'UPDATE_CLIENTIDENTIFIER';
        input = sealIdentity(tenantKey, commandInput(req, { supported: [...IDENTITY_FIELDS], extra: { clientId: id } }));
      } else {
        command = 'UPDATE_CLIENT';
        input = commandInput(req, { supported: UPDATE_FIELDS, dates: ['dateOfBirth'], extra: { clientId: id } });
        await withDatatables(req, input);
      }
      const outcome = await commandBus.execute(command, input, { principal: req.principal, idempotencyKey: req.get(IDEMPOTENCY_KEY_HEADER) });
      sendCommandOutcome(res, outcome);
    }
  },
  commandDispatchRoute({
    method: 'post',
    path: '/:clientId',
    resource: 'client',
    verbs: {
      activate: { command: 'ACTIVATE_CLIENT', input: transitionInput('activationDate') },
      close: { command: 'CLOSE_CLIENT', input: transitionInput('closureDate', ['closureReasonId']) },
      reject: { command: 'REJECT_CLIENT', input: transitionInput('rejectionDate', ['rejectionReasonId']) },
      withdraw: { command: 'WITHDRAW_CLIENT', input: transitionInput('withdrawalDate', ['withdrawalReasonId']) },
      reactivate: { command: 'REACTIVATE_CLIENT', input: transitionInput('reactivationDate') },
      undoRejection: { command: 'UNDOREJECT_CLIENT', input: transitionInput('reopenedDate') },
      undoWithdrawal: { command: 'UNDOWITHDRAWAL_CLIENT', input: transitionInput('reopenedDate') },
      assignStaff: { command: 'ASSIGNSTAFF_CLIENT', input: staffInput },
      unassignStaff: { command: 'UNASSIGNSTAFF_CLIENT', input: staffInput }
    }
  })
];

export const SEARCH_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_CLIENT' },
    handler: async (req, res) => {
      const text = queryText(req, 'query');
      if (text === undefined) {
        throw validationErrors([parameterError('validation.msg.search.query.cannot.be.blank', 'The parameter `query` is mandatory.', 'query')]);
      }
      const resources = (queryText(req, 'resource') ?? 'clients')
        .split(',')
        .map((r) => r.trim().toLowerCase())
        .filter(Boolean);
      // Only clients are searchable so far; loans join in P2. [A] clientIdentifiers would match identity
      // numbers, which search results must not reveal: not served.
      if (!resources.includes('clients')) {
        res.json([]);
        return;
      }
      const found = await readClientSearch(tenantKeyOf(req), text, {
        exact: queryFlag(req, 'exactMatch'),
        mobileNo: normaliseMobileNo(text)
      });
      res.json(found.map(searchData));
    }
  }
];
