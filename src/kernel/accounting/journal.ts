/**
 * Manual journal entries (05-modules/accounting.md FR-ACC-04, FR-ACC-05; Fineract `POST /journalentries`
 * and `POST /journalentries/{transactionId}?command=reverse`).
 *
 * - CREATE_JOURNALENTRY: debits and credits on accounts that allow manual entries, balanced, dated not after
 *   the business date and not in a closed period. It always waits for a checker (FR-ACC-04: maker-checker
 *   mandatory), unless the maker holds CHECKER_SUPER_USER. Its transactionId is `M` + the id of the command
 *   that posts it (the approval's, for a held entry), as Fineract generates it when the entry is posted.
 *   The currency must be one the tenant has enabled.
 * - REVERSE_JOURNALENTRY: mirrors a manual entry under a new transactionId; maker-checker as the tenant
 *   sets it. A reversal is dated the original date when that is open, else the first open date (BR-ACC-03).
 * - Payment details (accountNumber, checkNumber, routingCode, receiptNumber, bankNumber) are accepted and
 *   recorded with the command; Fineract's accounting-rule templates (`accountingRule`) are not served yet.
 */

import { z } from 'zod';
import { defineCommand } from '../../platform/commands/define.js';
import { EntityNotFoundError } from '../../platform/commands/errors.js';
import { Money } from '../../platform/money/index.js';
import { findCurrency, findOffice, findPaymentType, officeNotFound } from '../organisation/contract.js';
import { postManual, reverseManual, type ManualLine } from './posting.js';
import { entityId, isoDate } from './shared.js';

const RESOURCE = 'GLJournalEntry';

const decimal = z.string().regex(/^-?\d+(\.\d+)?$/, 'must be a decimal number');
const line = z
  .object({ glAccountId: entityId, amount: decimal, comments: z.string().max(500).nullish() })
  .strict();
const paymentDetail = {
  accountNumber: z.string().max(50).nullish(),
  checkNumber: z.string().max(50).nullish(),
  routingCode: z.string().max(50).nullish(),
  receiptNumber: z.string().max(50).nullish(),
  bankNumber: z.string().max(50).nullish()
};

const createSchema = z
  .object({
    officeId: entityId,
    currencyCode: z.string().regex(/^[A-Z]{3}$/),
    transactionDate: isoDate,
    referenceNumber: z.string().max(100).nullish(),
    comments: z.string().max(500).nullish(),
    paymentTypeId: entityId.nullish(),
    credits: z.array(line).max(500).default([]),
    debits: z.array(line).max(500).default([]),
    ...paymentDetail
  })
  .strict();

export const createJournalEntry = defineCommand({
  type: 'CREATE_JOURNALENTRY',
  permission: 'CREATE_JOURNALENTRY',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: createSchema,
  requiresChecker: () => Promise.resolve(true),
  async handle({ tx, payload: p, businessDate, commandId, principal, audit, emit }) {
    if (!(await findOffice(tx, p.officeId))) throw officeNotFound(p.officeId);
    if (!(await findCurrency(tx, p.currencyCode))?.enabled) {
      throw new EntityNotFoundError('error.msg.currency.currencyCode.invalid', `Currency with identifier ${p.currencyCode} does not exist`, p.currencyCode);
    }
    if (p.paymentTypeId && !(await findPaymentType(tx, p.paymentTypeId))) {
      throw new EntityNotFoundError('error.msg.payment.type.invalid', `Payment Type with identifier ${p.paymentTypeId} does not exist`, p.paymentTypeId);
    }
    const lines = (items: typeof p.debits): ManualLine[] =>
      items.map((i) => ({ glAccountId: i.glAccountId, amount: Money.of(i.amount, p.currencyCode), ...(i.comments ? { comments: i.comments } : {}) }));
    const transactionRef = `M${commandId}`;
    const entry = await postManual(
      { tx, commandId, businessDate, principal, emit },
      {
        officeId: p.officeId,
        currency: p.currencyCode,
        date: p.transactionDate,
        debits: lines(p.debits),
        credits: lines(p.credits),
        transactionRef,
        source: { type: 'MANUAL', id: commandId },
        ...(p.paymentTypeId ? { paymentTypeId: p.paymentTypeId } : {}),
        ...(p.referenceNumber ? { referenceNumber: p.referenceNumber } : {}),
        ...(p.comments ? { comments: p.comments } : {})
      }
    );
    audit({ entity: 'journal_entry', entityId: entry.id, after: { transactionId: transactionRef, officeId: p.officeId, date: p.transactionDate, lines: entry.lines.length } });
    return { result: { officeId: p.officeId, transactionId: transactionRef }, entity: 'journal_entry', entityId: entry.id };
  }
});

export const reverseJournalEntry = defineCommand({
  type: 'REVERSE_JOURNALENTRY',
  permission: 'REVERSE_JOURNALENTRY',
  resource: RESOURCE,
  capability: 'kernel',
  idempotency: 'optional',
  schema: z.object({ transactionId: z.string().min(1).max(100), comments: z.string().max(500).nullish() }).strict(),
  async handle({ tx, payload: p, businessDate, commandId, principal, audit, emit }) {
    const newRef = `M${commandId}`;
    const reversals = await reverseManual({ tx, commandId, businessDate, principal, emit }, p.transactionId, {
      newRef,
      ...(p.comments ? { comments: p.comments } : {}),
      source: { type: 'MANUAL', id: commandId }
    });
    audit({ entity: 'journal_entry', entityId: reversals[0]!.id, after: { transactionId: newRef, reverses: p.transactionId } });
    return { result: { transactionId: newRef }, entity: 'journal_entry', entityId: reversals[0]!.id };
  }
});

export const JOURNAL_ENTRY_COMMANDS = [createJournalEntry, reverseJournalEntry];
