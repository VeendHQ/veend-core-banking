/**
 * Client commands (Clients FR-CLI-01..07, BR-CLI-01..05; Fineract ClientsApiResource). They run under the
 * kernel role.
 *
 * - CREATE_CLIENT (C2) de-duplicates (BR-CLI-02): when an ACTIVE client has the same mobile number or BVN,
 *   it answers that client with `deduplicated: true` instead of creating another, which is what
 *   veend-tenant's search-then-create does today. With `strictCreate` it refuses with 409 instead.
 * - UPDATE_CLIENT (C4) changes names and contact details. BVN and NIN change through
 *   UPDATE_CLIENTIDENTIFIER, a separate permission, so a tenant can put identity changes under
 *   maker-checker without holding every contact update (FR-CLI-04).
 * - BVN and NIN arrive sealed (src/platform/pii): commands, the command log and the maker-checker inbox
 *   never see them in clear. Entity audit and events record that they changed, never their value.
 * - The lifecycle (FR-CLI-05) follows Fineract: activate, close, reject, withdraw, reactivate,
 *   undoRejection, undoWithdrawal, plus assignStaff and unassignStaff.
 * [A version] Error codes marked [A] follow Fineract's `error.msg.client.<action>.<reason>` pattern and are
 * unverified against the pinned release (D12).
 */

import { z, ZodError, type ZodIssue } from 'zod';
import { defineCommand, type CommandContext } from '../../platform/commands/define.js';
import {
  CommandValidationError,
  DataIntegrityViolationError,
  DomainRuleError,
  DuplicateEntityError,
  EntityNotFoundError
} from '../../platform/commands/errors.js';
import { uniqueViolation, type TxHandle } from '../../platform/tx/index.js';
import { findOffice, findStaff, officeNotFound, staffNotFound, type Office } from '../organisation/contract.js';
import {
  CLIENT_STATUS,
  clientNotFound,
  findActiveDuplicate,
  getClient,
  LEGAL_FORM,
  lockIdentity,
  type Client,
  type ClientStatus
} from './model.js';
import { normaliseMobileNo } from './phone.js';

const RESOURCE = 'client';
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const isoDate = z
  .string()
  .regex(ISO_DATE)
  .refine((v) => new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v, { message: 'Not a calendar date' });
const id = z.number().int().positive();
const name = (max: number) => z.string().trim().min(1).max(max);

/** A mobile number, normalised to E.164 (BR-CLI-01). */
const mobileNo = z
  .string()
  .max(50)
  .transform((raw, ctx) => {
    if (raw.trim() === '') return null;
    const e164 = normaliseMobileNo(raw);
    if (!e164) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'The parameter `mobileNo` must be a mobile number: +234…, 0… (11 digits) or another E.164 number.',
        params: { fineractCode: 'validation.msg.client.mobileNo.invalid.format' }
      });
      return z.NEVER;
    }
    return e164;
  });

/** A BVN or NIN as the API layer passes it: sealed, with its lookup hash. */
const sealed = z.object({ sealed: z.string().min(1), hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
export type SealedInput = z.infer<typeof sealed>;

/** Fineract's `datatables` array on create and update (C2). Only `userdata` exists until Extensibility. */
const datatables = z.array(z.object({ registeredTableName: z.string().min(1), data: z.record(z.string(), z.unknown()) }).strict());

const NAME_FIELDS = ['firstname', 'middlename', 'lastname'] as const;

interface Names {
  legalFormId?: number | null;
  firstname?: string | null;
  middlename?: string | null;
  lastname?: string | null;
  fullname?: string | null;
}

/** Fineract's name rules: a full name, or a first and last name, never both; entities need the full name. */
function nameIssues(v: Names): ZodIssue[] {
  const issues: ZodIssue[] = [];
  const issue = (path: string, code: string, message: string) =>
    issues.push({ code: z.ZodIssueCode.custom, path: [path], message, params: { fineractCode: code } });
  if (v.fullname) {
    for (const field of NAME_FIELDS) {
      if (v[field]) {
        issue(field, `validation.msg.client.${field}.cannot.also.be.provided.when.fullname.is.populated`, `The parameter \`${field}\` cannot be given with \`fullname\`.`);
      }
    }
  } else {
    if (v.legalFormId === LEGAL_FORM.ENTITY) issue('fullname', 'validation.msg.client.fullname.cannot.be.blank', 'The parameter `fullname` is mandatory.');
    else {
      if (!v.firstname) issue('firstname', 'validation.msg.client.firstname.cannot.be.blank', 'The parameter `firstname` is mandatory.');
      if (!v.lastname) issue('lastname', 'validation.msg.client.lastname.cannot.be.blank', 'The parameter `lastname` is mandatory.');
    }
  }
  return issues;
}

function invalid(issues: ZodIssue[]): CommandValidationError {
  return new CommandValidationError(RESOURCE, new ZodError(issues));
}

function datedIssue(path: string, message: string): ZodIssue {
  return { code: z.ZodIssueCode.custom, path: [path], message, params: { fineractCode: `validation.msg.client.${path}.cannot.be.blank` } };
}

// ---------------------------------------------------------------------------------------------
// Shared checks

async function officeOf(tx: TxHandle, officeId: number): Promise<Office> {
  const office = await findOffice(tx, officeId);
  if (!office) throw officeNotFound(officeId);
  return office;
}

/** The staff member must exist, be active and work in the client's office or one above it. */
async function checkStaff(tx: TxHandle, staffId: number, office: Office): Promise<void> {
  const staff = await findStaff(tx, staffId);
  if (!staff) throw staffNotFound(staffId);
  if (!staff.isActive) throw new DomainRuleError('error.msg.client.staff.inactive', `Staff with identifier ${staffId} is not active.`, staffId);
  const staffOffice = await officeOf(tx, staff.officeId);
  if (!office.hierarchy.startsWith(staffOffice.hierarchy)) {
    // [A] Fineract's code for a staff member outside the client's office hierarchy is unverified.
    throw new DomainRuleError(
      'error.msg.client.staff.not.in.office.hierarchy',
      `Staff with identifier ${staffId} does not work in the client's office or an office above it.`,
      staffId
    );
  }
}

/** A transition date: not after the business date, not before `earliest` (BR-CLI-03 and the timeline). */
function checkDate(param: string, date: string, businessDate: string, earliest: Array<{ date: string | undefined; what: string }>): void {
  if (date > businessDate) {
    throw new DomainRuleError(`error.msg.client.${param}.in.the.future`, `The ${param} cannot be after the business date ${businessDate}.`, date);
  }
  for (const bound of earliest) {
    if (bound.date && date < bound.date) {
      throw new DomainRuleError(`error.msg.client.${param}.before.${bound.what}`, `The ${param} cannot be before the ${bound.what} ${bound.date}.`, date, bound.date);
    }
  }
}

function duplicateIntegrity(field: 'mobileNo' | 'bvn', value?: string): DataIntegrityViolationError {
  return new DataIntegrityViolationError(
    `error.msg.client.duplicate.${field}`,
    field === 'mobileNo' ? `An active client with mobile number ${value} already exists` : 'An active client with this BVN already exists',
    field,
    ...(field === 'mobileNo' ? [value] : [])
  );
}

function clientIntegrityError(err: unknown, input: { externalId?: string | null; mobileNo?: string | null }): unknown {
  switch (uniqueViolation(err)) {
    case 'client_external_id_unique':
      return new DataIntegrityViolationError(
        'error.msg.client.duplicate.externalId',
        `Client with externalId \`${input.externalId}\` already exists`,
        'externalId',
        input.externalId
      );
    case 'client_mobile_active_unique':
      return duplicateIntegrity('mobileNo', input.mobileNo ?? undefined);
    case 'client_bvn_active_unique':
      return duplicateIntegrity('bvn');
    default:
      return err;
  }
}

/** `userdata` (C2/C4): email is a column (FR-EXT-05); its other keys wait under attributes._legacy (BR-EXT-01). */
function readDatatables(tables: z.infer<typeof datatables> | undefined): { email?: string; legacy?: Record<string, unknown> } {
  if (!tables?.length) return {};
  let email: string | undefined;
  let legacy: Record<string, unknown> | undefined;
  for (const table of tables) {
    if (table.registeredTableName !== 'userdata') {
      throw new EntityNotFoundError('error.msg.datatable.not.found', `Datatable \`${table.registeredTableName}\` does not exist`, table.registeredTableName);
    }
    const { email: e, ...rest } = table.data;
    if (typeof e === 'string' && e.trim() !== '') email = e.trim().slice(0, 100);
    if (Object.keys(rest).length) legacy = { ...legacy, ...rest };
  }
  return { ...(email !== undefined ? { email } : {}), ...(legacy ? { legacy } : {}) };
}

function withLegacy(attributes: Record<string, unknown>, legacy: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!legacy) return attributes;
  const old = (attributes._legacy as Record<string, unknown> | undefined) ?? {};
  const oldUserdata = (old.userdata as Record<string, unknown> | undefined) ?? {};
  return { ...attributes, _legacy: { ...old, userdata: { ...oldUserdata, ...legacy } } };
}

/** What audit and events may record about a client: no BVN or NIN, only whether one is held. */
function auditView(c: Client): Omit<Client, 'attributes' | 'version'> {
  const view: Partial<Client> = { ...c };
  delete view.attributes;
  delete view.version;
  return view as Omit<Client, 'attributes' | 'version'>;
}

function clientEvent(ctx: CommandContext<unknown>, type: 'client.created' | 'client.updated' | 'client.closed', c: Client, data: Record<string, unknown>) {
  ctx.emit({
    type,
    aggregate: { type: 'client', id: c.id, ...(c.externalId ? { externalId: c.externalId } : {}) },
    data: { clientId: c.id, accountNo: c.accountNo, officeId: c.officeId, status: c.status, ...data }
  });
}

function ids(c: Pick<Client, 'id' | 'officeId' | 'externalId'>) {
  return { officeId: c.officeId, clientId: c.id, resourceId: c.id, ...(c.externalId ? { resourceExternalId: c.externalId } : {}) };
}

// ---------------------------------------------------------------------------------------------
// CREATE_CLIENT (C2)

const createSchema = z
  .object({
    officeId: id,
    legalFormId: z.union([z.literal(1), z.literal(2)]).optional(),
    firstname: name(50).optional(),
    middlename: name(50).optional(),
    lastname: name(50).optional(),
    fullname: name(100).optional(),
    mobileNo: mobileNo.optional(),
    emailAddress: z.string().trim().max(100).optional(),
    externalId: name(100).optional(),
    dateOfBirth: isoDate.optional(),
    staffId: id.optional(),
    active: z.boolean(),
    activationDate: isoDate.optional(),
    submittedOnDate: isoDate.optional(),
    datatables: datatables.optional(),
    bvn: sealed.optional(),
    nin: sealed.optional(),
    /** [Extension] OAuth2 callers' `?strictCreate=true`: 409 on a duplicate instead of the existing client. */
    strictCreate: z.boolean().optional()
  })
  .strict()
  .superRefine((v, ctx) => {
    for (const issue of nameIssues(v)) ctx.addIssue(issue);
    if (v.active && !v.activationDate) ctx.addIssue(datedIssue('activationDate', 'The parameter `activationDate` is mandatory.'));
  });

export const createClient = defineCommand({
  type: 'CREATE_CLIENT',
  permission: 'CREATE_CLIENT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: createSchema,
  async handle(ctx) {
    const { tx, payload, principal, businessDate, audit } = ctx;
    const office = await officeOf(tx, payload.officeId);
    if (payload.staffId !== undefined) await checkStaff(tx, payload.staffId, office);

    const submittedOn =
      payload.submittedOnDate ?? (payload.activationDate && payload.activationDate < businessDate ? payload.activationDate : businessDate);
    checkDate('submittedOnDate', submittedOn, businessDate, [{ date: office.openingDate, what: 'office.opening.date' }]);
    if (payload.active) {
      checkDate('activationDate', payload.activationDate!, businessDate, [
        { date: office.openingDate, what: 'office.opening.date' },
        { date: submittedOn, what: 'submittedOnDate' }
      ]);
    }

    const mobile = payload.mobileNo ?? null;
    await lockIdentity(tx, { mobileNo: mobile, bvnHash: payload.bvn?.hash });
    const duplicate = await findActiveDuplicate(tx, { mobileNo: mobile, bvnHash: payload.bvn?.hash });
    if (duplicate) {
      if (payload.strictCreate) {
        throw new DuplicateEntityError(
          'error.msg.client.duplicate',
          `An active client with the same ${duplicate.by === 'bvn' ? 'BVN' : 'mobile number'} already exists: client ${duplicate.client.id}.`,
          duplicate.client.id
        );
      }
      return { result: { ...ids(duplicate.client), deduplicated: true }, entity: 'client', entityId: duplicate.client.id };
    }

    const extra = readDatatables(payload.datatables);
    let clientId: number;
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO client (office_id, staff_id, status, legal_form, firstname, middlename, lastname, fullname, mobile_no, email,
                             external_id, date_of_birth, bvn_enc, bvn_hash, nin_enc, nin_hash, submitted_on, submitted_by,
                             activation_date, activated_by, attributes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, decode($13, 'base64'), $14, decode($15, 'base64'), $16, $17, $18,
                 $19, $20, $21::jsonb)
         RETURNING id`,
        [
          payload.officeId,
          payload.staffId ?? null,
          payload.active ? CLIENT_STATUS.ACTIVE : CLIENT_STATUS.PENDING,
          payload.legalFormId ?? LEGAL_FORM.PERSON,
          payload.firstname ?? null,
          payload.middlename ?? null,
          payload.lastname ?? null,
          payload.fullname ?? null,
          mobile,
          payload.emailAddress || extra.email || null,
          payload.externalId ?? null,
          payload.dateOfBirth ?? null,
          payload.bvn?.sealed ?? null,
          payload.bvn?.hash ?? null,
          payload.nin?.sealed ?? null,
          payload.nin?.hash ?? null,
          submittedOn,
          principal.actorId,
          payload.active ? payload.activationDate! : null,
          payload.active ? principal.actorId : null,
          JSON.stringify(withLegacy({}, extra.legacy))
        ]
      );
      clientId = Number(row.id);
    } catch (err) {
      throw clientIntegrityError(err, { externalId: payload.externalId, mobileNo: mobile });
    }
    const created = await getClient(tx, clientId);
    audit({ entity: 'client', entityId: clientId, after: auditView(created) });
    clientEvent(ctx, 'client.created', created, {});
    return { result: ids(created), entity: 'client', entityId: clientId };
  }
});

// ---------------------------------------------------------------------------------------------
// UPDATE_CLIENT (C4)

async function lockClient(tx: TxHandle, clientId: number): Promise<Client> {
  if ((await tx.lockForUpdate('client', [clientId])).length === 0) throw clientNotFound(clientId);
  return getClient(tx, clientId);
}

export const updateClient = defineCommand({
  type: 'UPDATE_CLIENT',
  permission: 'UPDATE_CLIENT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({
      clientId: id,
      legalFormId: z.union([z.literal(1), z.literal(2)]).optional(),
      firstname: name(50).nullable().optional(),
      middlename: name(50).nullable().optional(),
      lastname: name(50).nullable().optional(),
      fullname: name(100).nullable().optional(),
      mobileNo: mobileNo.nullable().optional(),
      emailAddress: z.string().trim().max(100).nullable().optional(),
      externalId: name(100).nullable().optional(),
      dateOfBirth: isoDate.nullable().optional(),
      staffId: id.nullable().optional(),
      datatables: datatables.optional()
    })
    .strict(),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    const { clientId, datatables: tables, ...patch } = payload;
    const before = await lockClient(tx, clientId);
    const extra = readDatatables(tables);
    if (extra.email !== undefined && patch.emailAddress === undefined) patch.emailAddress = extra.email;

    const current = {
      legalFormId: before.legalForm as number,
      firstname: before.firstname ?? null,
      middlename: before.middlename ?? null,
      lastname: before.lastname ?? null,
      fullname: before.fullname ?? null,
      mobileNo: before.mobileNo ?? null,
      emailAddress: before.emailAddress ?? null,
      externalId: before.externalId ?? null,
      dateOfBirth: before.dateOfBirth ?? null,
      staffId: before.staffId ?? null
    };
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch) as Array<[keyof typeof current, unknown]>) {
      if (value === undefined) continue;
      const next = value === '' ? null : value;
      if ((current[key] ?? null) !== next) changes[key] = next;
    }
    const next = { ...current, ...changes } as typeof current;
    const issues = nameIssues(next);
    if (issues.length) throw invalid(issues);

    if ('staffId' in changes && next.staffId !== null) await checkStaff(tx, next.staffId, await officeOf(tx, before.officeId));
    if ('mobileNo' in changes && next.mobileNo && before.status === CLIENT_STATUS.ACTIVE) {
      await lockIdentity(tx, { mobileNo: next.mobileNo });
      if (await findActiveDuplicate(tx, { mobileNo: next.mobileNo, excludeId: clientId })) throw duplicateIntegrity('mobileNo', next.mobileNo);
    }

    const attributes = withLegacy(before.attributes, extra.legacy);
    const attributesChanged = attributes !== before.attributes;
    if (Object.keys(changes).length > 0 || attributesChanged) {
      try {
        await tx.execute(
          `UPDATE client SET legal_form = $2, firstname = $3, middlename = $4, lastname = $5, fullname = $6, mobile_no = $7, email = $8,
                             external_id = $9, date_of_birth = $10, staff_id = $11, attributes = $12::jsonb
            WHERE id = $1`,
          [
            clientId,
            next.legalFormId,
            next.firstname,
            next.middlename,
            next.lastname,
            next.fullname,
            next.mobileNo,
            next.emailAddress,
            next.externalId,
            next.dateOfBirth,
            next.staffId,
            JSON.stringify(attributes)
          ]
        );
      } catch (err) {
        throw clientIntegrityError(err, next);
      }
      const after = await getClient(tx, clientId);
      audit({ entity: 'client', entityId: clientId, before: auditView(before), after: auditView(after) });
      clientEvent(ctx, 'client.updated', after, { changed: Object.keys(changes).concat(attributesChanged ? ['attributes'] : []) });
    }
    if ('dateOfBirth' in changes) Object.assign(changes, { dateFormat: 'yyyy-MM-dd', locale: 'en' });
    return { result: { ...ids(before), changes }, entity: 'client', entityId: clientId };
  }
});

// ---------------------------------------------------------------------------------------------
// UPDATE_CLIENTIDENTIFIER: BVN and NIN (FR-CLI-02, FR-CLI-04)

export const updateClientIdentity = defineCommand({
  type: 'UPDATE_CLIENTIDENTIFIER',
  permission: 'UPDATE_CLIENTIDENTIFIER',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z
    .object({ clientId: id, bvn: sealed.nullable().optional(), nin: sealed.nullable().optional() })
    .strict()
    .refine((v) => v.bvn !== undefined || v.nin !== undefined, { message: 'Send `bvn` or `nin`.', path: ['bvn'] }),
  async handle(ctx) {
    const { tx, payload, audit } = ctx;
    const before = await lockClient(tx, payload.clientId);
    const [stored] = await tx.query<{ bvn_hash: string | null; nin_hash: string | null }>('SELECT bvn_hash, nin_hash FROM client WHERE id = $1', [
      payload.clientId
    ]);
    const changes: Record<string, string> = {};
    const sets: string[] = [];
    const bind: Array<string | number | null> = [payload.clientId];
    for (const field of ['bvn', 'nin'] as const) {
      const value = payload[field];
      if (value === undefined) continue;
      const old = stored[`${field}_hash`];
      if ((value?.hash ?? null) === old) continue;
      changes[field] = value ? 'changed' : 'removed';
      bind.push(value?.sealed ?? null, value?.hash ?? null);
      sets.push(`${field}_enc = decode($${bind.length - 1}, 'base64'), ${field}_hash = $${bind.length}`);
    }
    if (changes.bvn === 'changed' && before.status === CLIENT_STATUS.ACTIVE) {
      await lockIdentity(tx, { bvnHash: payload.bvn!.hash });
      if (await findActiveDuplicate(tx, { bvnHash: payload.bvn!.hash, excludeId: before.id })) throw duplicateIntegrity('bvn');
    }
    if (sets.length > 0) {
      try {
        await tx.execute(`UPDATE client SET ${sets.join(', ')} WHERE id = $1`, bind);
      } catch (err) {
        throw clientIntegrityError(err, {});
      }
      audit({ entity: 'client', entityId: before.id, before: { hasBvn: before.hasBvn, hasNin: before.hasNin }, after: changes });
      clientEvent(ctx, 'client.updated', before, { changed: Object.keys(changes) });
    }
    return { result: { ...ids(before), changes }, entity: 'client', entityId: before.id };
  }
});

// ---------------------------------------------------------------------------------------------
// Lifecycle (FR-CLI-05)

const STATUS_NAME: Record<ClientStatus, string> = { 100: 'pending', 300: 'active', 600: 'closed', 700: 'rejected', 800: 'withdrawn' };

interface TransitionSpec {
  type: string;
  /** Fineract's action word in its error codes: activation, close, reject, ... */
  action: string;
  dateParam: string;
  reasonParam?: string;
  from: ClientStatus;
  to: ClientStatus;
  dateColumn: string;
  byColumn: string;
  reasonColumn?: string;
  /** The dates the transition date may not precede. */
  earliest: (c: Client, office: Office) => Array<{ date: string | undefined; what: string }>;
  /** Further checks before the change (duplicates on activation, open loans on closure). */
  check?: (tx: TxHandle, c: Client) => Promise<void>;
}

function defineTransition(spec: TransitionSpec) {
  const shape: Record<string, z.ZodTypeAny> = { clientId: id, [spec.dateParam]: isoDate };
  // [A] Fineract requires the reason (a code value); it is optional until the codes module exists.
  if (spec.reasonParam) shape[spec.reasonParam] = id.optional();
  return defineCommand({
    type: spec.type,
    permission: spec.type,
    resource: RESOURCE,
    capability: 'kernel',
    idempotency: 'optional',
    schema: z.object(shape).strict(),
    async handle(ctx) {
      const { tx, payload, principal, businessDate, audit } = ctx;
      const p = payload as Record<string, unknown> & { clientId: number };
      const before = await lockClient(tx, p.clientId);
      if (before.status !== spec.from) {
        const postfix = before.status === spec.to && spec.to === CLIENT_STATUS.ACTIVE ? 'is.already.active' : `is.not.${STATUS_NAME[spec.from]}`;
        throw new DomainRuleError(
          `error.msg.client.${spec.action}.${postfix}`,
          `Client with identifier ${before.id} is ${STATUS_NAME[before.status]}; ${spec.action} needs a ${STATUS_NAME[spec.from]} client.`,
          before.id
        );
      }
      const date = p[spec.dateParam] as string;
      checkDate(spec.dateParam, date, businessDate, spec.earliest(before, await officeOf(tx, before.officeId)));
      await spec.check?.(tx, before);

      const reason = spec.reasonParam ? ((p[spec.reasonParam] as number | undefined) ?? null) : undefined;
      await tx.execute(
        `UPDATE client SET status = $2, ${spec.dateColumn} = $3, ${spec.byColumn} = $4${spec.reasonColumn ? `, ${spec.reasonColumn} = $5` : ''} WHERE id = $1`,
        spec.reasonColumn ? [before.id, spec.to, date, principal.actorId, reason ?? null] : [before.id, spec.to, date, principal.actorId]
      );
      const after = await getClient(tx, before.id);
      audit({ entity: 'client', entityId: before.id, before: { status: before.status }, after: { status: spec.to, [spec.dateParam]: date } });
      clientEvent(ctx, spec.to === CLIENT_STATUS.CLOSED ? 'client.closed' : 'client.updated', after, { changed: ['status'] });
      return { result: ids(before), entity: 'client', entityId: before.id };
    }
  });
}

export const activateClient = defineTransition({
  type: 'ACTIVATE_CLIENT',
  action: 'activation',
  dateParam: 'activationDate',
  from: CLIENT_STATUS.PENDING,
  to: CLIENT_STATUS.ACTIVE,
  dateColumn: 'activation_date',
  byColumn: 'activated_by',
  earliest: (c, office) => [
    { date: office.openingDate, what: 'office.opening.date' },
    { date: c.submittedOn, what: 'submittedOnDate' },
    { date: c.reactivatedOn, what: 'reactivationDate' },
    { date: c.reopenedOn, what: 'reopenedDate' }
  ],
  async check(tx, c) {
    const [keys] = await tx.query<{ bvn_hash: string | null }>('SELECT bvn_hash FROM client WHERE id = $1', [c.id]);
    await lockIdentity(tx, { mobileNo: c.mobileNo, bvnHash: keys.bvn_hash });
    const duplicate = await findActiveDuplicate(tx, { mobileNo: c.mobileNo, bvnHash: keys.bvn_hash, excludeId: c.id });
    if (duplicate) throw duplicateIntegrity(duplicate.by, duplicate.by === 'mobileNo' ? c.mobileNo : undefined);
  }
});

export const closeClient = defineTransition({
  type: 'CLOSE_CLIENT',
  action: 'close',
  dateParam: 'closureDate',
  reasonParam: 'closureReasonId',
  from: CLIENT_STATUS.ACTIVE,
  to: CLIENT_STATUS.CLOSED,
  dateColumn: 'closed_on',
  byColumn: 'closed_by',
  reasonColumn: 'closure_reason_id',
  earliest: (c) => [{ date: c.activationDate, what: 'activationDate' }]
  // BR-CLI-04 (no loan in status 100/200/300/700) joins here when loans exist (P2).
});

export const rejectClient = defineTransition({
  type: 'REJECT_CLIENT',
  action: 'reject',
  dateParam: 'rejectionDate',
  reasonParam: 'rejectionReasonId',
  from: CLIENT_STATUS.PENDING,
  to: CLIENT_STATUS.REJECTED,
  dateColumn: 'rejected_on',
  byColumn: 'rejected_by',
  reasonColumn: 'rejection_reason_id',
  earliest: (c) => [{ date: c.submittedOn, what: 'submittedOnDate' }]
});

export const withdrawClient = defineTransition({
  type: 'WITHDRAW_CLIENT',
  action: 'withdraw',
  dateParam: 'withdrawalDate',
  reasonParam: 'withdrawalReasonId',
  from: CLIENT_STATUS.PENDING,
  to: CLIENT_STATUS.WITHDRAWN,
  dateColumn: 'withdrawn_on',
  byColumn: 'withdrawn_by',
  reasonColumn: 'withdrawal_reason_id',
  earliest: (c) => [{ date: c.submittedOn, what: 'submittedOnDate' }]
});

export const reactivateClient = defineTransition({
  type: 'REACTIVATE_CLIENT',
  action: 'reactivation',
  dateParam: 'reactivationDate',
  from: CLIENT_STATUS.CLOSED,
  to: CLIENT_STATUS.PENDING,
  dateColumn: 'reactivated_on',
  byColumn: 'reactivated_by',
  earliest: (c) => [{ date: c.closedOn, what: 'closureDate' }]
});

export const undoRejectClient = defineTransition({
  type: 'UNDOREJECT_CLIENT',
  action: 'undorejection',
  dateParam: 'reopenedDate',
  from: CLIENT_STATUS.REJECTED,
  to: CLIENT_STATUS.PENDING,
  dateColumn: 'reopened_on',
  byColumn: 'reopened_by',
  earliest: (c) => [{ date: c.rejectedOn, what: 'rejectionDate' }]
});

export const undoWithdrawClient = defineTransition({
  type: 'UNDOWITHDRAWAL_CLIENT',
  action: 'undowithdrawal',
  dateParam: 'reopenedDate',
  from: CLIENT_STATUS.WITHDRAWN,
  to: CLIENT_STATUS.PENDING,
  dateColumn: 'reopened_on',
  byColumn: 'reopened_by',
  earliest: (c) => [{ date: c.withdrawnOn, what: 'withdrawalDate' }]
});

// ---------------------------------------------------------------------------------------------
// Staff assignment

export const assignStaff = defineCommand({
  type: 'ASSIGNSTAFF_CLIENT',
  permission: 'ASSIGNSTAFF_CLIENT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ clientId: id, staffId: id }).strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockClient(tx, payload.clientId);
    await checkStaff(tx, payload.staffId, await officeOf(tx, before.officeId));
    const changes: Record<string, unknown> = {};
    if (before.staffId !== payload.staffId) {
      await tx.execute('UPDATE client SET staff_id = $2 WHERE id = $1', [before.id, payload.staffId]);
      changes.staffId = payload.staffId;
      audit({ entity: 'client', entityId: before.id, before: { staffId: before.staffId ?? null }, after: { staffId: payload.staffId } });
    }
    return { result: { ...ids(before), changes }, entity: 'client', entityId: before.id };
  }
});

export const unassignStaff = defineCommand({
  type: 'UNASSIGNSTAFF_CLIENT',
  permission: 'UNASSIGNSTAFF_CLIENT',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ clientId: id, staffId: id }).strict(),
  async handle({ tx, payload, audit }) {
    const before = await lockClient(tx, payload.clientId);
    if (before.staffId !== payload.staffId) {
      // [A] Fineract's code for unassigning a staff member the client does not have is unverified.
      throw new DomainRuleError(
        'error.msg.client.not.assigned.to.staff',
        `Client with identifier ${before.id} is not assigned to staff ${payload.staffId}.`,
        before.id,
        payload.staffId
      );
    }
    await tx.execute('UPDATE client SET staff_id = NULL WHERE id = $1', [before.id]);
    audit({ entity: 'client', entityId: before.id, before: { staffId: before.staffId }, after: { staffId: null } });
    return { result: { ...ids(before), changes: { staffId: null } }, entity: 'client', entityId: before.id };
  }
});

export const CLIENT_COMMANDS = [
  createClient,
  updateClient,
  updateClientIdentity,
  activateClient,
  closeClient,
  rejectClient,
  withdrawClient,
  reactivateClient,
  undoRejectClient,
  undoWithdrawClient,
  assignStaff,
  unassignStaff
];
