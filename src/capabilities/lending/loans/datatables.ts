/**
 * A loan's datatable rows (Extensibility, 05-modules/extensibility-datatables.md; compat L3 `datatables`
 * on create and L10 `PUT /datatables/loandata/{loanId}`). Rows live in `loan.attributes`, one key per
 * datatable, checked against the datatable's definition by the attributes kernel, as a client's do.
 * Writing a loan's rows needs UPDATE_LOAN and reading them READ_LOAN (entity permissions, not Fineract's
 * per-datatable ones: decided in P1).
 */

import { z } from 'zod';
import { defineCommand, type CommandContext } from '../../../platform/commands/define.js';
import type { TxHandle } from '../../../platform/tx/index.js';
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
} from '../../../kernel/attributes/contract.js';
import { getLoan } from './store.js';

/** A registered datatable of m_loan. */
async function loanDatatable(tx: TxHandle, name: string): Promise<Datatable> {
  const datatable = await getRegisteredDatatable(tx, name);
  if (datatable.apptable !== 'm_loan') throw datatableNotFound(name);
  return datatable;
}

/** Applies the `datatables` array of a loan application to the loan's attributes. */
export async function applyLoanDatatables(
  tx: TxHandle,
  loan: { id: number; attributes: Record<string, unknown> },
  tables: ReadonlyArray<{ registeredTableName?: string; data?: Record<string, unknown> }> | undefined,
  strict: boolean
): Promise<{ attributes: Record<string, unknown>; changed: boolean }> {
  let attributes = loan.attributes;
  let last: Datatable | undefined;
  for (const table of tables ?? []) {
    const datatable = await loanDatatable(tx, table.registeredTableName ?? '');
    const result = applyEntry({
      datatable,
      attributes,
      current: entryOf(datatable, attributes, {}),
      data: table.data ?? {},
      mode: 'upsert',
      strict,
      entityId: loan.id
    });
    await checkUnique(tx, datatable, result.entry, loan.id, Object.keys(result.changes));
    attributes = result.attributes;
    last = datatable;
  }
  if (last) await checkDocument(tx, last, attributes);
  return { attributes, changed: canonicalJson(attributes) !== canonicalJson(loan.attributes) };
}

const entrySchema = z
  .object({
    loanId: z.number().int().positive(),
    datatable: z.string().min(1),
    data: z.record(z.string(), z.unknown()).default({}),
    /** BR-EXT-01: OAuth2 callers' `?strict=true` refuses unknown columns. */
    strict: z.boolean().optional()
  })
  .strict();

async function writeEntry(ctx: CommandContext<z.output<typeof entrySchema>>, mode: EntryMode) {
  const { tx, payload, audit } = ctx;
  const loan = await getLoan(tx, payload.loanId, { lock: true });
  const datatable = await loanDatatable(tx, payload.datatable);
  const current = entryOf(datatable, loan.attributes, {});
  const result = applyEntry({ datatable, attributes: loan.attributes, current, data: payload.data, mode, strict: payload.strict, entityId: loan.id });
  await checkUnique(tx, datatable, result.entry, loan.id, Object.keys(result.changes));
  const changed = mode !== 'update' || Object.keys(result.changes).length > 0 || result.legacyKeys.length > 0;
  if (changed) {
    await checkDocument(tx, datatable, result.attributes);
    await tx.execute('UPDATE loan SET attributes = $2::jsonb, updated_at = now() WHERE id = $1', [loan.id, JSON.stringify(result.attributes)]);
    audit({
      entity: 'loan_datatable',
      entityId: loan.id,
      before: { datatable: datatable.name, entry: current ?? null },
      after: { datatable: datatable.name, entry: result.entry ?? null }
    });
    ctx.emit({ type: 'loan.updated', aggregate: { type: 'loan', id: loan.id }, data: { loanId: loan.id, changed: ['attributes'], datatable: datatable.name } });
  }
  const ids = { officeId: loan.account.officeId, clientId: loan.account.clientId, loanId: loan.id, resourceId: loan.id };
  const changes = mode === 'update' && Object.keys(result.changes).length ? { changes: result.changes } : {};
  return { result: { ...ids, ...changes }, entity: 'loan', entityId: loan.id };
}

const entryCommand = (type: string, mode: EntryMode) =>
  defineCommand({
    type,
    permission: 'UPDATE_LOAN',
    resource: 'datatable',
    capability: 'lending',
    idempotency: 'optional',
    schema: entrySchema,
    handle: (ctx) => writeEntry(ctx, mode)
  });

export const LOAN_DATATABLE_COMMANDS = [
  entryCommand('CREATE_LOAN_DATATABLE_ENTRY', 'create'),
  entryCommand('UPDATE_LOAN_DATATABLE_ENTRY', 'update'),
  entryCommand('DELETE_LOAN_DATATABLE_ENTRY', 'delete')
];
