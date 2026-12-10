/**
 * The client read model (Clients §5, §7): one client, lists with Fineract's paging, search (C1) and the
 * duplicate lookup the create and activate commands use (FR-CLI-06).
 */

import type { TxHandle } from '../../platform/tx/index.js';
import { EntityNotFoundError } from '../../platform/commands/errors.js';

/** Fineract ClientStatus ids (FR-CLI-05). */
export const CLIENT_STATUS = { PENDING: 100, ACTIVE: 300, CLOSED: 600, REJECTED: 700, WITHDRAWN: 800 } as const;
export type ClientStatus = (typeof CLIENT_STATUS)[keyof typeof CLIENT_STATUS];

/** Fineract LegalForm ids. */
export const LEGAL_FORM = { PERSON: 1, ENTITY: 2 } as const;
export type LegalForm = (typeof LEGAL_FORM)[keyof typeof LEGAL_FORM];

export interface Client {
  id: number;
  accountNo: string;
  externalId?: string;
  status: ClientStatus;
  legalForm: LegalForm;
  officeId: number;
  officeName: string;
  staffId?: number;
  staffName?: string;
  firstname?: string;
  middlename?: string;
  lastname?: string;
  fullname?: string;
  displayName: string;
  mobileNo?: string;
  emailAddress?: string;
  dateOfBirth?: string;
  submittedOn: string;
  submittedBy?: string;
  activationDate?: string;
  activatedBy?: string;
  closedOn?: string;
  closedBy?: string;
  rejectedOn?: string;
  withdrawnOn?: string;
  reactivatedOn?: string;
  reopenedOn?: string;
  hasBvn: boolean;
  hasNin: boolean;
  attributes: Record<string, unknown>;
  version: number;
}

interface ClientRow {
  id: string;
  account_no: string;
  external_id: string | null;
  status: number;
  legal_form: number;
  office_id: string;
  office_name: string;
  staff_id: string | null;
  staff_name: string | null;
  firstname: string | null;
  middlename: string | null;
  lastname: string | null;
  fullname: string | null;
  display_name: string;
  mobile_no: string | null;
  email: string | null;
  date_of_birth: string | null;
  submitted_on: string;
  submitted_by: string | null;
  activation_date: string | null;
  activated_by: string | null;
  closed_on: string | null;
  closed_by: string | null;
  rejected_on: string | null;
  withdrawn_on: string | null;
  reactivated_on: string | null;
  reopened_on: string | null;
  has_bvn: boolean;
  has_nin: boolean;
  attributes: Record<string, unknown>;
  version: number;
  total?: string;
}

const COLUMNS = `
  c.id, c.account_no, c.external_id, c.status, c.legal_form, c.office_id, o.name AS office_name, c.staff_id,
  s.display_name AS staff_name, c.firstname, c.middlename, c.lastname, c.fullname, c.display_name, c.mobile_no, c.email,
  c.date_of_birth::text AS date_of_birth, c.submitted_on::text AS submitted_on, c.submitted_by,
  c.activation_date::text AS activation_date, c.activated_by, c.closed_on::text AS closed_on, c.closed_by,
  c.rejected_on::text AS rejected_on, c.withdrawn_on::text AS withdrawn_on,
  c.reactivated_on::text AS reactivated_on, c.reopened_on::text AS reopened_on,
  c.bvn_hash IS NOT NULL AS has_bvn, c.nin_hash IS NOT NULL AS has_nin, c.attributes, c.version`;
const FROM = 'FROM client c JOIN office o ON o.id = c.office_id LEFT JOIN staff s ON s.id = c.staff_id';

const opt = <K extends string, V>(key: K, value: V | null | undefined) => (value === null || value === undefined ? {} : ({ [key]: value } as Record<K, V>));

function client(row: ClientRow): Client {
  return {
    id: Number(row.id),
    accountNo: row.account_no,
    ...opt('externalId', row.external_id),
    status: Number(row.status) as ClientStatus,
    legalForm: Number(row.legal_form) as LegalForm,
    officeId: Number(row.office_id),
    officeName: row.office_name,
    ...opt('staffId', row.staff_id === null ? null : Number(row.staff_id)),
    ...opt('staffName', row.staff_name),
    ...opt('firstname', row.firstname),
    ...opt('middlename', row.middlename),
    ...opt('lastname', row.lastname),
    ...opt('fullname', row.fullname),
    displayName: row.display_name,
    ...opt('mobileNo', row.mobile_no),
    ...opt('emailAddress', row.email),
    ...opt('dateOfBirth', row.date_of_birth),
    submittedOn: row.submitted_on,
    ...opt('submittedBy', row.submitted_by),
    ...opt('activationDate', row.activation_date),
    ...opt('activatedBy', row.activated_by),
    ...opt('closedOn', row.closed_on),
    ...opt('closedBy', row.closed_by),
    ...opt('rejectedOn', row.rejected_on),
    ...opt('withdrawnOn', row.withdrawn_on),
    ...opt('reactivatedOn', row.reactivated_on),
    ...opt('reopenedOn', row.reopened_on),
    hasBvn: row.has_bvn,
    hasNin: row.has_nin,
    attributes: row.attributes ?? {},
    version: Number(row.version)
  };
}

export function clientNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.client.id.invalid', `Client with identifier ${id} does not exist`, id);
}

export function clientExternalIdNotFound(externalId: string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.client.external.id.invalid', `Client with external id ${externalId} does not exist`, externalId);
}

export async function findClient(tx: TxHandle, id: number): Promise<Client | undefined> {
  const [row] = await tx.query<ClientRow>(`SELECT ${COLUMNS} ${FROM} WHERE c.id = $1`, [id]);
  return row ? client(row) : undefined;
}

export async function getClient(tx: TxHandle, id: number): Promise<Client> {
  const found = await findClient(tx, id);
  if (!found) throw clientNotFound(id);
  return found;
}

export async function findClientByExternalId(tx: TxHandle, externalId: string): Promise<Client | undefined> {
  const [row] = await tx.query<ClientRow>(`SELECT ${COLUMNS} ${FROM} WHERE c.external_id = $1`, [externalId]);
  return row ? client(row) : undefined;
}

export const CLIENT_ORDER_BY = ['id', 'displayName', 'accountNo', 'externalId', 'officeId', 'submittedOnDate'] as const;
export type ClientOrderBy = (typeof CLIENT_ORDER_BY)[number];
const ORDER_COLUMN: Record<ClientOrderBy, string> = {
  id: 'c.id',
  displayName: 'c.display_name',
  accountNo: 'c.account_no',
  externalId: 'c.external_id',
  officeId: 'c.office_id',
  submittedOnDate: 'c.submitted_on'
};

export const CLIENT_STATUS_FILTERS = ['pending', 'active', 'closed', 'rejected', 'withdrawn'] as const;
export type ClientStatusFilter = (typeof CLIENT_STATUS_FILTERS)[number];
const STATUS_OF: Record<ClientStatusFilter, ClientStatus> = {
  pending: 100,
  active: 300,
  closed: 600,
  rejected: 700,
  withdrawn: 800
};

export interface ClientQuery {
  /** Clients of this office and the offices below it, as Fineract filters by office. */
  officeId?: number;
  externalId?: string;
  /** Case-insensitive substring of the display name. */
  displayName?: string;
  status?: ClientStatusFilter;
  /** E.164, already normalised. */
  mobileNo?: string;
  /** BVN lookup hashes (current key first). */
  bvnHashes?: readonly string[];
  orderBy?: ClientOrderBy;
  sortOrder?: 'ASC' | 'DESC';
  offset?: number;
  limit?: number;
}

export const DEFAULT_PAGE_SIZE = 200;
export const MAX_PAGE_SIZE = 1000;

export interface ClientPage {
  totalFilteredRecords: number;
  pageItems: Client[];
}

export async function listClients(tx: TxHandle, query: ClientQuery = {}): Promise<ClientPage> {
  const where: string[] = [];
  const bind: Array<string | number | string[]> = [];
  const param = (value: string | number | string[]) => {
    bind.push(value);
    return `$${bind.length}`;
  };
  if (query.officeId !== undefined) where.push(`o.hierarchy LIKE (SELECT hierarchy FROM office WHERE id = ${param(query.officeId)}) || '%'`);
  if (query.externalId !== undefined) where.push(`c.external_id = ${param(query.externalId)}`);
  if (query.displayName !== undefined) {
    const escaped = query.displayName.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`);
    where.push(`lower(c.display_name) LIKE '%' || ${param(escaped)} || '%'`);
  }
  if (query.status !== undefined) where.push(`c.status = ${param(STATUS_OF[query.status])}`);
  if (query.mobileNo !== undefined) where.push(`c.mobile_no = ${param(query.mobileNo)}`);
  if (query.bvnHashes !== undefined) where.push(`c.bvn_hash = ANY(${param([...query.bvnHashes])}::text[])`);
  const column = ORDER_COLUMN[query.orderBy ?? 'id'];
  const direction = query.sortOrder === 'DESC' ? 'DESC' : 'ASC';
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE);
  const offset = Math.max(query.offset ?? 0, 0);
  const rows = await tx.query<ClientRow>(
    `SELECT ${COLUMNS}, count(*) OVER () AS total ${FROM}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ${column} ${direction} NULLS LAST, c.id ${direction} LIMIT ${limit} OFFSET ${offset}`,
    bind
  );
  let total = rows.length > 0 ? Number(rows[0].total) : 0;
  if (rows.length === 0 && offset > 0) {
    const [count] = await tx.query<{ n: string }>(`SELECT count(*) AS n ${FROM}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`, bind);
    total = Number(count.n);
  }
  return { totalFilteredRecords: total, pageItems: rows.map(client) };
}

export const SEARCH_LIMIT = 200;

/**
 * Fineract's `/search` over clients (C1): the query matches the display name, account number, external id
 * or mobile number, as a substring unless `exact`. A query that reads as a phone number also matches its
 * E.164 form, so veend-tenant's `0803…` finds `+234803…`.
 */
export async function searchClients(tx: TxHandle, text: string, options: { exact?: boolean; mobileNo?: string } = {}): Promise<Client[]> {
  const needle = text.trim();
  const pattern = options.exact ? needle.toLowerCase() : `%${needle.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const op = options.exact ? '=' : 'LIKE';
  const rows = await tx.query<ClientRow>(
    `SELECT ${COLUMNS} ${FROM}
      WHERE lower(c.display_name) ${op} $1 OR lower(c.account_no) ${op} $1 OR lower(c.external_id) ${op} $1
         OR lower(c.mobile_no) ${op} $1 OR ($2::text IS NOT NULL AND c.mobile_no = $2)
      ORDER BY c.id LIMIT ${SEARCH_LIMIT}`,
    [pattern, options.mobileNo ?? null]
  );
  return rows.map(client);
}

export interface Duplicate {
  client: Client;
  by: 'mobileNo' | 'bvn';
}

/** An active client with this mobile number or BVN (FR-CLI-06), other than `excludeId`. BVN matches first. */
export async function findActiveDuplicate(
  tx: TxHandle,
  keys: { mobileNo?: string | null; bvnHash?: string | null; excludeId?: number }
): Promise<Duplicate | undefined> {
  if (keys.bvnHash) {
    const [row] = await tx.query<ClientRow>(`SELECT ${COLUMNS} ${FROM} WHERE c.status = 300 AND c.bvn_hash = $1 AND c.id <> $2 ORDER BY c.id LIMIT 1`, [
      keys.bvnHash,
      keys.excludeId ?? 0
    ]);
    if (row) return { client: client(row), by: 'bvn' };
  }
  if (keys.mobileNo) {
    const [row] = await tx.query<ClientRow>(`SELECT ${COLUMNS} ${FROM} WHERE c.status = 300 AND c.mobile_no = $1 AND c.id <> $2 ORDER BY c.id LIMIT 1`, [
      keys.mobileNo,
      keys.excludeId ?? 0
    ]);
    if (row) return { client: client(row), by: 'mobileNo' };
  }
  return undefined;
}

/**
 * Serialise duplicate checks on these keys across transactions (advisory locks, held to commit, taken in
 * sorted order so two commands cannot deadlock). Check-then-write is then safe without catching the
 * unique index's violation, which would abort the transaction.
 */
export async function lockIdentity(tx: TxHandle, keys: { mobileNo?: string | null; bvnHash?: string | null }): Promise<void> {
  const names = [keys.mobileNo ? `client.mobile:${keys.mobileNo}` : undefined, keys.bvnHash ? `client.bvn:${keys.bvnHash}` : undefined]
    .filter((k): k is string => k !== undefined)
    .sort();
  for (const name of names) await tx.advisoryLock(`${tx.schema}:${name}`);
}

/** A client's sealed BVN and NIN (for READ_CLIENT_PII callers; ./pii-access.ts). */
export async function readSealedIdentity(tx: TxHandle, id: number): Promise<{ bvn?: Buffer; nin?: Buffer } | undefined> {
  const [row] = await tx.query<{ bvn_enc: Buffer | null; nin_enc: Buffer | null }>('SELECT bvn_enc, nin_enc FROM client WHERE id = $1', [id]);
  if (!row) return undefined;
  return { ...(row.bvn_enc ? { bvn: row.bvn_enc } : {}), ...(row.nin_enc ? { nin: row.nin_enc } : {}) };
}
