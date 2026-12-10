/**
 * A client's datatable rows (Extensibility FR-EXT-02/04 on clients; Fineract `/datatables/{name}/{clientId}`
 * and the `datatables` array of POST/PUT /clients).
 *
 * - Rows live in `client.attributes` under the datatable's name; `userdata.email` is the client's email
 *   column (FR-EXT-05). The attributes area validates them (src/kernel/attributes).
 * - CREATE/UPDATE/DELETE_CLIENT_DATATABLE_ENTRY need UPDATE_CLIENT: a client's custom fields are part of
 *   the client (spec §10), so maker-checker on UPDATE_CLIENT holds them too.
 * - A datatable limited to an entity sub-type (PERSON/ENTITY) takes rows of clients of that legal form only.
 */

import { z } from 'zod';
import { defineCommand, type CommandContext } from '../../platform/commands/define.js';
import { DomainRuleError } from '../../platform/commands/errors.js';
import type { TxHandle } from '../../platform/tx/index.js';
import {
  applyEntry,
  canonicalJson,
  checkDocument,
  checkUnique,
  datatableNotFound,
  entryOf,
  getRegisteredDatatable,
  type Datatable,
  type EntryMode
} from '../attributes/contract.js';
import { getClient, LEGAL_FORM, type Client, type LegalForm } from './model.js';
import { auditView, clientEvent, ids, lockClient } from './shared.js';

const SUBTYPE_OF: Record<LegalForm, 'PERSON' | 'ENTITY'> = { [LEGAL_FORM.PERSON]: 'PERSON', [LEGAL_FORM.ENTITY]: 'ENTITY' };

/** A registered datatable of m_client that a client of this legal form may have rows in. */
export async function clientDatatable(tx: TxHandle, name: string, legalForm: LegalForm): Promise<Datatable> {
  const datatable = await getRegisteredDatatable(tx, name);
  if (datatable.apptable !== 'm_client') throw datatableNotFound(name);
  if (datatable.entitySubType && datatable.entitySubType !== SUBTYPE_OF[legalForm]) {
    // [A] Fineract's code is unverified (D12).
    throw new DomainRuleError(
      'error.msg.datatable.entity.subtype.mismatch',
      `Datatable \`${datatable.name}\` is for ${datatable.entitySubType} clients.`,
      datatable.name
    );
  }
  return datatable;
}

export interface ClientDatatablesResult {
  attributes: Record<string, unknown>;
  /** The email the rows set (userdata.email), when they set one. */
  email?: string | null;
  changed: boolean;
}

/**
 * The `datatables` array of POST/PUT /clients: each row is created or merged (upsert). Checks unique
 * columns and the whole document; the caller stores the result.
 */
export async function applyClientDatatables(
  tx: TxHandle,
  client: { id: number; attributes: Record<string, unknown>; emailAddress?: string | null; legalForm: LegalForm },
  tables: ReadonlyArray<{ registeredTableName?: string; data?: Record<string, unknown> }> | undefined,
  strict: boolean
): Promise<ClientDatatablesResult> {
  let attributes = client.attributes;
  let email = client.emailAddress ?? null;
  let emailSet = false;
  let lastDatatable: Datatable | undefined;
  for (const table of tables ?? []) {
    const datatable = await clientDatatable(tx, table.registeredTableName ?? '', client.legalForm);
    const result = applyEntry({
      datatable,
      attributes,
      current: entryOf(datatable, attributes, { email }),
      data: table.data ?? {},
      mode: 'upsert',
      strict,
      entityId: client.id
    });
    await checkUnique(tx, datatable, result.entry, client.id, Object.keys(result.changes));
    attributes = result.attributes;
    if ('email' in result.tableColumns) {
      email = result.tableColumns.email as string | null;
      emailSet = true;
    }
    lastDatatable = datatable;
  }
  if (lastDatatable) await checkDocument(tx, lastDatatable, attributes);
  return { attributes, ...(emailSet ? { email } : {}), changed: canonicalJson(attributes) !== canonicalJson(client.attributes) };
}

// ---------------------------------------------------------------------------------------------
// /datatables/{name}/{clientId}

const entrySchema = z
  .object({
    clientId: z.number().int().positive(),
    datatable: z.string().min(1),
    data: z.record(z.string(), z.unknown()).default({}),
    /** BR-EXT-01: OAuth2 callers' `?strict=true` refuses unknown columns. */
    strict: z.boolean().optional()
  })
  .strict();

async function writeEntry(ctx: CommandContext<z.output<typeof entrySchema>>, mode: EntryMode) {
  const { tx, payload, audit } = ctx;
  const before = await lockClient(tx, payload.clientId);
  const datatable = await clientDatatable(tx, payload.datatable, before.legalForm);
  const current = entryOf(datatable, before.attributes, { email: before.emailAddress });
  const result = applyEntry({
    datatable,
    attributes: before.attributes,
    current,
    data: payload.data,
    mode,
    strict: payload.strict,
    entityId: before.id
  });
  await checkUnique(tx, datatable, result.entry, before.id, Object.keys(result.changes));
  const emailChanged = 'email' in result.tableColumns;
  const changed = mode !== 'update' || Object.keys(result.changes).length > 0 || result.legacyKeys.length > 0;
  if (changed) {
    await checkDocument(tx, datatable, result.attributes);
    await tx.execute(`UPDATE client SET attributes = $2::jsonb${emailChanged ? ', email = $3' : ''} WHERE id = $1`, [
      before.id,
      JSON.stringify(result.attributes),
      ...(emailChanged ? [(result.tableColumns.email as string | null) ?? null] : [])
    ]);
    const after: Client = await getClient(tx, before.id);
    audit({
      entity: 'client_datatable',
      entityId: before.id,
      before: { datatable: datatable.name, entry: current ?? null },
      after: { datatable: datatable.name, entry: result.entry ?? null }
    });
    if (emailChanged) audit({ entity: 'client', entityId: before.id, before: auditView(before), after: auditView(after) });
    clientEvent(ctx, 'client.updated', after, { changed: ['attributes', ...(emailChanged ? ['emailAddress'] : [])], datatable: datatable.name });
  }
  const changes = mode === 'update' && Object.keys(result.changes).length ? { changes: result.changes } : {};
  return { result: { ...ids(before), ...changes }, entity: 'client', entityId: before.id };
}

const entryCommand = (type: string, mode: EntryMode) =>
  defineCommand({
    type,
    permission: 'UPDATE_CLIENT',
    resource: 'datatable',
    capability: 'kernel',
    idempotency: 'optional',
    schema: entrySchema,
    handle: (ctx) => writeEntry(ctx, mode)
  });

export const createClientDatatableEntry = entryCommand('CREATE_CLIENT_DATATABLE_ENTRY', 'create');
export const updateClientDatatableEntry = entryCommand('UPDATE_CLIENT_DATATABLE_ENTRY', 'update');
export const deleteClientDatatableEntry = entryCommand('DELETE_CLIENT_DATATABLE_ENTRY', 'delete');

export const CLIENT_DATATABLE_COMMANDS = [createClientDatatableEntry, updateClientDatatableEntry, deleteClientDatatableEntry] as const;
