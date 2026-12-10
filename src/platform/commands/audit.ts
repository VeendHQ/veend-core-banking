/**
 * The command log and its hash chain (FR-PLT-07, BR-PLT-06), and entity before/after audit.
 *
 * A row is written once, at its final status (db/migrations/tenant/0003_commands.sql), and extends the
 * tenant's chain: `hash = sha256(prev_hash ‖ id ‖ type ‖ payload_hash ‖ status ‖ finished_at)`. Appending
 * locks the chain head until the transaction ends, so chain order is commit order. `verifyCommandChain`
 * recomputes every link and every payload hash.
 */

import type { ActorType } from '../iam/principal.js';
import { withTenantTx, type TxHandle } from '../tx/index.js';
import { canonicalHash, canonicalJson, sha256Hex } from './canonical.js';
import type { EntityChange } from './define.js';
import type { ErrorSummary } from './errors.js';
import { readBusinessDate } from '../business-date/store.js';

/**
 * A row's status. Every row is final for what it records: PENDING_APPROVAL records that a command was
 * held for a checker (maker-checker); its decision is a later row with `heldCommandId` pointing back.
 */
export type FinalStatus = 'SUCCEEDED' | 'FAILED' | 'REJECTED' | 'PENDING_APPROVAL' | 'EXPIRED';

export interface CommandLogEntry {
  /** Reserved with `reserveCommandId`; reserved here when absent. */
  id?: number;
  type: string;
  permission: string;
  entity?: string;
  entityId?: number | string | bigint;
  actorType: ActorType;
  actorId: string;
  status: FinalStatus;
  payload: unknown;
  idempotencyKey?: string;
  /** NUMERIC(19,6) text and ISO currency, when the command moves an amount. */
  amount?: { value: string; currency: string };
  result?: unknown;
  error?: ErrorSummary;
  submittedAt: Date;
  /** The business date the row is written on; read in the transaction when absent. */
  businessDate?: string;
  /** Maker-checker: who made and who checked the held command this row decides. */
  makerId?: string;
  checkerId?: string;
  approvedAt?: Date;
  /** Maker-checker: the PENDING_APPROVAL row this row decides. */
  heldCommandId?: number;
}

const SEP = '\u001f';

/** The chain link of one row (BR-PLT-06). */
export function chainHash(prevHash: string, id: number | string, type: string, payloadHash: string, status: string, finishedAt: Date): string {
  return sha256Hex([prevHash, String(id), type, payloadHash, status, finishedAt.toISOString()].join(SEP));
}

/** The chain's first `prev_hash`: sha256 of the tenant key. */
export function genesisHash(tenantKey: string): string {
  return sha256Hex(tenantKey);
}

/** Reserve the next `command_log` id, so the handler and entity audit can use it before the row exists. */
export async function reserveCommandId(tx: TxHandle): Promise<number> {
  const [row] = await tx.query<{ id: string }>("SELECT nextval(pg_get_serial_sequence('command_log', 'id')) AS id");
  return Number(row.id);
}

/** Write a finished command and extend the chain. Returns the row's id and hash. */
export async function appendCommandLog(tx: TxHandle, entry: CommandLogEntry): Promise<{ id: number; hash: string }> {
  const id = entry.id ?? (await reserveCommandId(tx));
  const businessDate = entry.businessDate ?? (await readBusinessDate(tx));
  const payload = canonicalJson(entry.payload);
  const payloadHash = sha256Hex(payload);
  const [head] = await tx.query<{ last_seq: string; last_hash: string }>('SELECT last_seq, last_hash FROM command_chain FOR UPDATE');
  if (!head) throw new Error('command_chain has no head row; the tenant schema is not migrated');
  const seq = BigInt(head.last_seq) + 1n;
  const finishedAt = new Date();
  const hash = chainHash(head.last_hash, id, entry.type, payloadHash, entry.status, finishedAt);
  await tx.execute(
    `INSERT INTO command_log (id, chain_seq, type, permission_code, entity, entity_id, actor_type, actor_id, status,
                              payload_canonical, payload_hash, idempotency_key, amount, currency, result, error,
                              submitted_at, finished_at, prev_hash, hash, business_date,
                              maker_id, checker_id, approved_at, held_command_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15::jsonb, $16::jsonb, $17, $18, $19, $20, $21,
             $22, $23, $24, $25)`,
    [
      id,
      seq.toString(),
      entry.type,
      entry.permission,
      entry.entity ?? null,
      entry.entityId === undefined ? null : String(entry.entityId),
      entry.actorType,
      entry.actorId,
      entry.status,
      payload,
      payloadHash,
      entry.idempotencyKey ?? null,
      entry.amount?.value ?? null,
      entry.amount?.currency ?? null,
      entry.result === undefined ? null : canonicalJson(entry.result),
      entry.error === undefined ? null : canonicalJson(entry.error),
      entry.submittedAt,
      finishedAt,
      head.last_hash,
      hash,
      businessDate,
      entry.makerId ?? null,
      entry.checkerId ?? null,
      entry.approvedAt ?? null,
      entry.heldCommandId ?? null
    ]
  );
  await tx.execute('UPDATE command_chain SET last_seq = $1, last_hash = $2', [seq.toString(), hash]);
  return { id, hash };
}

/** Write the entity changes a command recorded. */
export async function writeEntityAudit(tx: TxHandle, commandId: number, changes: readonly EntityChange[]): Promise<void> {
  for (const change of changes) {
    if (change.before === undefined && change.after === undefined) continue;
    await tx.execute('INSERT INTO entity_audit (command_id, entity, entity_id, before, after) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)', [
      commandId,
      change.entity,
      change.entityId === undefined || change.entityId === null ? null : String(change.entityId),
      change.before === undefined ? null : canonicalJson(change.before),
      change.after === undefined ? null : canonicalJson(change.after)
    ]);
  }
}

export interface ChainVerification {
  ok: boolean;
  /** Rows checked. */
  checked: number;
  /** The first chain position that does not verify, and why. */
  broken?: { chainSeq: number; id: number; reason: 'prev_hash' | 'hash' | 'payload_hash' | 'sequence' | 'head' };
}

/** Recompute the tenant's chain from genesis to head. Reads in pages, so it works on long logs. */
export async function verifyCommandChain(tenantKey: string, pageSize = 1000): Promise<ChainVerification> {
  return withTenantTx({ tenant: tenantKey, statementTimeoutMs: 600_000 }, async (tx) => {
    let prev = genesisHash(tenantKey);
    let expectedSeq = 1n;
    let checked = 0;
    for (;;) {
      const rows = await tx.query<{
        id: string;
        chain_seq: string;
        type: string;
        status: string;
        payload_canonical: unknown;
        payload_hash: string;
        finished_at: Date;
        prev_hash: string;
        hash: string;
      }>(
        `SELECT id, chain_seq, type, status, payload_canonical, payload_hash, finished_at, prev_hash, hash
           FROM command_log WHERE chain_seq >= $1 ORDER BY chain_seq LIMIT $2`,
        [expectedSeq.toString(), pageSize]
      );
      for (const row of rows) {
        const at = { chainSeq: Number(row.chain_seq), id: Number(row.id) };
        if (BigInt(row.chain_seq) !== expectedSeq) return { ok: false, checked, broken: { ...at, reason: 'sequence' } };
        if (row.prev_hash !== prev) return { ok: false, checked, broken: { ...at, reason: 'prev_hash' } };
        if (canonicalHash(row.payload_canonical) !== row.payload_hash) return { ok: false, checked, broken: { ...at, reason: 'payload_hash' } };
        if (chainHash(prev, row.id, row.type, row.payload_hash, row.status, row.finished_at) !== row.hash) {
          return { ok: false, checked, broken: { ...at, reason: 'hash' } };
        }
        prev = row.hash;
        expectedSeq += 1n;
        checked += 1;
      }
      if (rows.length < pageSize) break;
    }
    const [head] = await tx.query<{ last_seq: string; last_hash: string }>('SELECT last_seq, last_hash FROM command_chain');
    if (!head || BigInt(head.last_seq) !== expectedSeq - 1n || head.last_hash !== prev) {
      return { ok: false, checked, broken: { chainSeq: Number(expectedSeq), id: 0, reason: 'head' } };
    }
    return { ok: true, checked };
  });
}
