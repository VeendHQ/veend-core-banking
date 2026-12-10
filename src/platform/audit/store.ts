/**
 * The audit trail as Fineract shows it (`AuditsApiResource`; platform-core §6 "backed by command_log").
 *
 * - One entry per `command_log` row: commands that ran, failed, were refused, or were held, and every
 *   maker-checker decision (its own row, pointing at the held one).
 * - `actionName` and `entityName` come from the command type, split at the first underscore, as
 *   Fineract's are: CREATE_CLIENT → CREATE / CLIENT, UPDATE_BUSINESS_DATE → UPDATE / BUSINESS_DATE.
 * - The maker is the caller that made the command (on a decision row, the maker of the held command) and
 *   the checker is the one who decided it. A user is shown by username, a service client by client id.
 * - Fineract's office, group, loan and savings filters wait for those modules. `clientId` matches the
 *   commands whose entity is that client (not yet its loans).
 * - The detail adds the entity before/after diffs from `entity_audit` [Extension].
 */

import type { BindValue } from '../tx/tx.js';
import type { TxHandle } from '../tx/index.js';

export type CommandStatus = 'PENDING_APPROVAL' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'REJECTED' | 'EXPIRED';

/**
 * Fineract's `CommandProcessingResultType` ids and values for our statuses. EXPIRED (6) is ours.
 * [A version] ids 4 and 5 are from newer Fineract releases; check against D12.
 */
export const PROCESSING_RESULTS: ReadonlyArray<{ id: number; code: string; value: string; statuses: readonly CommandStatus[] }> = [
  { id: 1, code: 'processingResultType.processed', value: 'Processed', statuses: ['SUCCEEDED'] },
  { id: 2, code: 'processingResultType.awaiting.approval', value: 'Awaiting Approval', statuses: ['PENDING_APPROVAL'] },
  { id: 3, code: 'processingResultType.rejected', value: 'Rejected', statuses: ['REJECTED'] },
  { id: 4, code: 'processingResultType.under.processing', value: 'Under Processing', statuses: ['RUNNING'] },
  { id: 5, code: 'processingResultType.error', value: 'Error', statuses: ['FAILED'] },
  { id: 6, code: 'processingResultType.expired', value: 'Expired', statuses: ['EXPIRED'] }
];

export function processingResultOf(status: CommandStatus): string {
  return PROCESSING_RESULTS.find((r) => r.statuses.includes(status))?.value ?? status;
}

export interface AuditFilter {
  actionName?: string;
  entityName?: string;
  resourceId?: number;
  makerId?: string;
  makerFrom?: Date;
  makerTo?: Date;
  checkerId?: string;
  checkerFrom?: Date;
  checkerTo?: Date;
  statuses?: readonly CommandStatus[];
  clientId?: number;
}

export const AUDIT_ORDER_BY = {
  id: 'id',
  actionName: 'action_name',
  entityName: 'entity_name',
  resourceId: 'entity_id',
  maker: 'maker_ref',
  madeOnDate: 'submitted_at',
  checker: 'checker_id',
  checkedOnDate: 'checked_on',
  processingResult: 'status'
} as const;
export type AuditOrderBy = keyof typeof AUDIT_ORDER_BY;

export interface AuditPage {
  offset: number;
  limit: number;
  orderBy: AuditOrderBy;
  sortOrder: 'ASC' | 'DESC';
}

export interface AuditEntry {
  id: number;
  type: string;
  actionName: string;
  entityName: string;
  /** `command_log.entity`, e.g. `client`. */
  entity?: string;
  resourceId?: number;
  status: CommandStatus;
  /** Username for a user, client id for a service or platform client. */
  maker: string;
  madeOn: Date;
  checker?: string;
  checkedOn?: Date;
  /** The command's input as recorded (secrets included: redact before showing it). */
  payload: unknown;
  /** On a maker-checker decision row: the held command it decides. */
  heldCommandId?: number;
  businessDate?: string;
  /** The error a FAILED or refused command answered with. */
  error?: unknown;
}

export interface EntityChangeRecord {
  entity: string;
  entityId?: number;
  before?: unknown;
  after?: unknown;
}

const BASE = `
  SELECT c.id, c.type, c.entity, c.entity_id, c.status, c.payload_canonical, c.held_command_id, c.business_date::text AS business_date,
         c.error, c.submitted_at,
         split_part(c.type, '_', 1) AS action_name,
         substr(c.type, length(split_part(c.type, '_', 1)) + 2) AS entity_name,
         COALESCE(c.maker_id, c.actor_id) AS maker_ref,
         CASE WHEN c.maker_id IS NULL THEN c.actor_type ELSE COALESCE(r.maker_type, c.actor_type) END AS maker_type,
         c.checker_id,
         r.checker_type,
         COALESCE(c.approved_at, CASE WHEN c.checker_id IS NOT NULL THEN c.finished_at END) AS checked_on
    FROM command_log c
    LEFT JOIN maker_checker_request r ON r.command_id = c.held_command_id`;

interface AuditRow {
  id: string;
  type: string;
  entity: string | null;
  entity_id: string | null;
  status: CommandStatus;
  payload_canonical: unknown;
  held_command_id: string | null;
  business_date: string | null;
  error: unknown;
  submitted_at: Date;
  action_name: string;
  entity_name: string;
  maker_ref: string;
  maker_type: string;
  checker_id: string | null;
  checker_type: string | null;
  checked_on: Date | null;
}

function where(filter: AuditFilter): { sql: string; bind: BindValue[] } {
  const clauses: string[] = [];
  const bind: BindValue[] = [];
  const add = (sql: string, value: BindValue) => {
    bind.push(value);
    clauses.push(sql.replace('?', `$${bind.length}`));
  };
  if (filter.actionName) add('a.action_name = ?', filter.actionName);
  if (filter.entityName) add('a.entity_name = ?', filter.entityName);
  if (filter.resourceId !== undefined) add('a.entity_id = ?', filter.resourceId);
  if (filter.makerId) add('a.maker_ref = ?', filter.makerId);
  if (filter.makerFrom) add('a.submitted_at >= ?', filter.makerFrom);
  if (filter.makerTo) add('a.submitted_at <= ?', filter.makerTo);
  if (filter.checkerId) add('a.checker_id = ?', filter.checkerId);
  if (filter.checkerFrom) add('a.checked_on >= ?', filter.checkerFrom);
  if (filter.checkerTo) add('a.checked_on <= ?', filter.checkerTo);
  if (filter.statuses) add('a.status = ANY(?::text[])', [...filter.statuses]);
  if (filter.clientId !== undefined) add("(a.entity = 'client' AND a.entity_id = ?)", filter.clientId);
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', bind };
}

async function withNames(tx: TxHandle, rows: AuditRow[]): Promise<AuditEntry[]> {
  const userIds = new Set<string>();
  for (const r of rows) {
    if (r.maker_type === 'USER') userIds.add(r.maker_ref);
    if (r.checker_id && r.checker_type === 'USER') userIds.add(r.checker_id);
  }
  const names = new Map<string, string>();
  const numeric = [...userIds].filter((id) => /^\d{1,18}$/.test(id));
  if (numeric.length) {
    for (const u of await tx.query<{ id: string; username: string }>('SELECT id, username FROM app_user WHERE id = ANY($1::bigint[])', [numeric])) {
      names.set(String(u.id), u.username);
    }
  }
  const nameOf = (ref: string, type: string | null) => (type === 'USER' ? (names.get(ref) ?? ref) : ref);
  return rows.map((r) => ({
    id: Number(r.id),
    type: r.type,
    actionName: r.action_name,
    entityName: r.entity_name,
    ...(r.entity ? { entity: r.entity } : {}),
    ...(r.entity_id !== null ? { resourceId: Number(r.entity_id) } : {}),
    status: r.status,
    maker: nameOf(r.maker_ref, r.maker_type),
    madeOn: r.submitted_at,
    ...(r.checker_id ? { checker: nameOf(r.checker_id, r.checker_type) } : {}),
    ...(r.checked_on ? { checkedOn: r.checked_on } : {}),
    payload: r.payload_canonical,
    ...(r.held_command_id ? { heldCommandId: Number(r.held_command_id) } : {}),
    ...(r.business_date ? { businessDate: r.business_date } : {}),
    ...(r.error ? { error: r.error } : {})
  }));
}

/** A page of audit entries matching the filter, and how many match in all. */
export async function listAudits(tx: TxHandle, filter: AuditFilter, page: AuditPage): Promise<{ total: number; entries: AuditEntry[] }> {
  const w = where(filter);
  const [count] = await tx.query<{ n: string }>(`SELECT count(*) AS n FROM (${BASE}) a ${w.sql}`, w.bind);
  const column = AUDIT_ORDER_BY[page.orderBy];
  const tiebreak = page.orderBy === 'id' ? '' : `, a.id ${page.sortOrder}`;
  const rows = await tx.query<AuditRow>(
    `SELECT * FROM (${BASE}) a ${w.sql}
      ORDER BY a.${column} ${page.sortOrder} NULLS LAST${tiebreak}
      LIMIT $${w.bind.length + 1} OFFSET $${w.bind.length + 2}`,
    [...w.bind, page.limit, page.offset]
  );
  return { total: Number(count?.n ?? 0), entries: await withNames(tx, rows) };
}

export async function findAudit(tx: TxHandle, id: number): Promise<(AuditEntry & { changes: EntityChangeRecord[] }) | undefined> {
  const [row] = await tx.query<AuditRow>(`SELECT * FROM (${BASE}) a WHERE a.id = $1`, [id]);
  if (!row) return undefined;
  const [entry] = await withNames(tx, [row]);
  const changes = await tx.query<{ entity: string; entity_id: string | null; before: unknown; after: unknown }>(
    'SELECT entity, entity_id, before, after FROM entity_audit WHERE command_id = $1 ORDER BY id',
    [id]
  );
  return {
    ...entry,
    changes: changes.map((c) => ({
      entity: c.entity,
      ...(c.entity_id !== null ? { entityId: Number(c.entity_id) } : {}),
      ...(c.before !== null ? { before: c.before } : {}),
      ...(c.after !== null ? { after: c.after } : {})
    }))
  };
}

/** The action and entity names commands can have: from the permission catalogue, as Fineract's template. */
export async function auditNames(tx: TxHandle): Promise<{ actionNames: string[]; entityNames: string[] }> {
  const rows = await tx.query<{ kind: 'action' | 'entity'; name: string }>(
    `SELECT DISTINCT 'action' AS kind, action AS name FROM permission
      WHERE action IS NOT NULL AND action <> 'READ' AND action NOT LIKE '%\\_CHECKER'
     UNION
     SELECT DISTINCT 'entity', entity FROM permission WHERE entity IS NOT NULL
     ORDER BY 1, 2`
  );
  return {
    actionNames: rows.filter((r) => r.kind === 'action').map((r) => r.name),
    entityNames: rows.filter((r) => r.kind === 'entity').map((r) => r.name)
  };
}
