/**
 * The account kernel (ADR-011; roadmap P3 "Account kernel"): contract tests against stub engines. Opening
 * accounts in their id spaces, the status machine and its history, events that move components and post
 * together, holds, statements read from the ledger (closing = ledger balance = the paired components,
 * also under random events), and the database's own rules.
 */

import { expect } from 'chai';
import fc from 'fast-check';
import { registerGlMappingSource } from '../../../../src/kernel/accounting/contract.js';
import {
  accountBalances,
  accountStatement,
  applyEvent,
  availableBalance,
  EngineRegistry,
  findAccount,
  heldTotal,
  listHolds,
  openAccount,
  placeHold,
  productEngines,
  reconcileAccount,
  releaseHold,
  statusHistory,
  updateTerms,
  type AccountContext,
  type AccountRef,
  type OpenAccountInput
} from '../../../../src/kernel/account/contract.js';
import { addDays, readBusinessDate } from '../../../../src/platform/business-date/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { Money } from '../../../../src/platform/money/index.js';
import type { OutboxEventInput } from '../../../../src/platform/outbox/index.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';
import { casa, termDeposit, type CasaTerms } from './stub-engines.js';

const TENANT = 'alpha';
type CodedError = { code?: string; message: string };

describe('kernel/account the account kernel (P3)', function () {
  this.timeout(120000);

  let businessDate: string;
  let commandId = 5000;
  let events: OutboxEventInput[] = [];
  const ctx = (tx: TxHandle): AccountContext => ({
    tx,
    commandId: ++commandId,
    businessDate,
    principal: principal({ tenantKey: TENANT }),
    emit: (e) => events.push(e)
  });
  const run = <T>(fn: (c: AccountContext) => Promise<T>) => withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => fn(ctx(tx)));
  const read = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx({ tenant: TENANT, assumeRole: true }, () => withCapability('kernel', fn));
  const owner = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
  const ngn = (amount: string) => Money.of(amount, 'NGN');
  const failure = async (p: Promise<unknown>): Promise<CodedError> => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e as CodedError
    );
    expect(err, 'expected a failure').to.not.equal(undefined);
    return err!;
  };
  const input = (overrides: Partial<OpenAccountInput<CasaTerms>> = {}): OpenAccountInput<CasaTerms> => ({
    kind: 'CASA',
    clientId: 1,
    officeId: 1,
    productId: 1,
    currency: 'NGN',
    terms: { accountingRule: 'CASH' },
    submittedOn: businessDate,
    ...overrides
  });
  let source = 0;
  const move = (ref: AccountRef, amount: string, extra: object = {}) =>
    run((c) => applyEvent<CasaTerms>(c, ref, { type: 'TXN', valueDate: businessDate, source: { type: 'SAVINGS_TRANSACTION', id: ++source }, movements: { LEDGER: ngn(amount) }, ...extra }));
  const activeAccount = async (overrides: Partial<OpenAccountInput<CasaTerms>> = {}) => {
    const opened = await run((c) => openAccount(c, input(overrides)));
    await run((c) => applyEvent(c, opened.ref, { type: 'APPROVE', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'approve' }));
    await run((c) => applyEvent(c, opened.ref, { type: 'ACTIVATE', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'activate' }));
    return opened.ref;
  };
  const ledger = (ref: AccountRef) => read((tx) => accountBalances(tx, ref, 'NGN')).then((b) => b.get('LEDGER')!.toDb());

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: TENANT, name: 'Alpha' });
    businessDate = await withTenantTx(TENANT, (tx) => readBusinessDate(tx));
    await owner(async (tx) => {
      await tx.execute(`INSERT INTO client (account_no, office_id, status, firstname, lastname, submitted_on, activation_date) VALUES ('000000001', 1, 300, 'Ada', 'Okafor', $1, $1)`, [businessDate]);
    });
    // Deposit rules are not seeded yet (deposits arrive in P5-D); the stub engine posts with these. The
    // application cannot write posting_rule, so the schema owner does.
    await getPool().query(`INSERT INTO t_${TENANT}__kernel.posting_rule (accounting_rule, event, part, debit_role, credit_role) VALUES
      ('CASH', 'DEPOSIT', 'TOTAL', 'FUND_SOURCE', 'SAVINGS_CONTROL'), ('CASH', 'WITHDRAWAL', 'TOTAL', 'SAVINGS_CONTROL', 'FUND_SOURCE')`);
    productEngines.register(casa).register(termDeposit);
    registerGlMappingSource({
      productType: 'CASA',
      capability: 'deposits',
      mappings: async () => [
        { role: 'FUND_SOURCE', glAccountId: 5 },
        { role: 'SAVINGS_CONTROL', glAccountId: 16 }
      ]
    });
  });

  after(async function () {
    productEngines.unregister('CASA');
    productEngines.unregister('TERM_DEPOSIT');
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  beforeEach(() => {
    events = [];
  });

  describe('the engine registry', function () {
    it('takes one engine per kind and checks its declaration', function () {
      const registry = new EngineRegistry().register(casa);
      expect(registry.get('CASA')).to.equal(casa);
      expect(() => registry.register(casa)).to.throw(/already registered/);
      expect(() => registry.get('LOAN')).to.throw(/No product engine/);
      expect(() => new EngineRegistry().register({ ...casa, kind: 'SHARES' as never })).to.throw(/Unknown account kind/);
      expect(() => new EngineRegistry().register({ ...casa, statusTransitions: { initial: 0, transitions: {} } })).to.throw(/initial status/);
      expect(() => new EngineRegistry().register({ ...casa, statement: { roles: [], normal: 'CREDIT', components: ['LEDGER'] } })).to.throw(/statement/);
    });
  });

  describe('opening accounts', function () {
    it('numbers accounts in their id space, opens components at zero and records the initial status', async function () {
      const a = await run((c) => openAccount(c, input({ externalId: 'ext-1' })));
      expect(a).to.deep.include({ ref: { space: 'SAVINGS', id: 1 }, kind: 'CASA', accountNo: '000000001', externalId: 'ext-1', status: 100, statusDate: businessDate, version: 0 });
      expect(a.terms).to.deep.equal({ accountingRule: 'CASH' });
      const balances = await read((tx) => accountBalances(tx, a.ref, 'NGN'));
      expect([...balances].map(([k, v]) => `${k}=${v.toDb()}`)).to.deep.equal(['ACCRUED=0.000000', 'LEDGER=0.000000']);
      expect(await read((tx) => statusHistory(tx, a.ref))).to.deep.equal([{ toStatus: 100, transition: 'submit', onDate: businessDate, createdBy: 'SERVICE:svc' }]);
      expect(events.map((e) => e.type)).to.deep.equal(['account.opened']);
      const td = await run((c) => openAccount(c, input({ kind: 'TERM_DEPOSIT' })));
      expect(td.ref).to.deep.equal({ space: 'SAVINGS', id: 2 });
    });

    it('keeps a migrated account\'s Fineract id and numbers later accounts after it', async function () {
      const migrated = await run((c) => openAccount(c, input({ id: 500, accountNo: 'SB-500' })));
      expect(migrated.ref.id).to.equal(500);
      expect(migrated.accountNo).to.equal('SB-500');
      expect((await run((c) => openAccount(c, input()))).ref.id).to.equal(501);
      // An earlier id does not move the sequence back.
      await run((c) => openAccount(c, input({ id: 300 })));
      expect((await run((c) => openAccount(c, input()))).ref.id).to.equal(502);
    });

    it('keeps loans and savings in separate id spaces', async function () {
      await owner((tx) =>
        tx.execute(
          `INSERT INTO financial_account (id_space, id, kind, account_no, client_id, office_id, product_id, currency_code, status, status_date, submitted_on)
           VALUES ('LOAN', 1, 'LOAN', '000000001', 1, 1, 1, 'NGN', 100, $1, $1)`,
          [businessDate]
        )
      );
      expect((await read((tx) => findAccount(tx, { space: 'LOAN', id: 1 })))!.kind).to.equal('LOAN');
      expect((await read((tx) => findAccount(tx, { space: 'SAVINGS', id: 1 })))!.kind).to.equal('CASA');
      const mismatch = await failure(
        owner((tx) =>
          tx.execute(
            `INSERT INTO financial_account (id_space, id, kind, account_no, client_id, office_id, product_id, currency_code, status, status_date, submitted_on)
             VALUES ('SAVINGS', 900, 'LOAN', 'X', 1, 1, 1, 'NGN', 100, $1, $1)`,
            [businessDate]
          )
        )
      );
      expect(mismatch.message).to.match(/financial_account_kind/);
    });

    it('refuses bad terms, duplicates and unknown references with codes', async function () {
      expect((await failure(run((c) => openAccount(c, input({ terms: { accountingRule: 'ACCRUAL' as never } }))))).code).to.equal(
        'error.msg.savingsaccount.accountingRule.invalid'
      );
      expect((await failure(run((c) => openAccount(c, input({ externalId: 'ext-1' }))))).code).to.equal('error.msg.savingsaccount.duplicate.externalId');
      expect((await failure(run((c) => openAccount(c, input({ accountNo: '000000001' }))))).code).to.equal('error.msg.savingsaccount.duplicate.accountNo');
      expect((await failure(run((c) => openAccount(c, input({ id: 500 }))))).code).to.equal('error.msg.savingsaccount.duplicate.id');
      expect((await failure(run((c) => openAccount(c, input({ clientId: 99 }))))).code).to.equal('error.msg.client.id.invalid');
      expect((await failure(run((c) => openAccount(c, input({ officeId: 99 }))))).code).to.equal('error.msg.office.id.invalid');
    });

    it('changes terms through the engine\'s validation', async function () {
      const ref = { space: 'SAVINGS' as const, id: 1 };
      const updated = await run((c) => updateTerms<CasaTerms>(c, ref, { accountingRule: 'NONE' }));
      expect(updated.terms).to.deep.equal({ accountingRule: 'NONE' });
      expect(updated.version).to.equal(1);
      await failure(run((c) => updateTerms(c, ref, { accountingRule: 'X' as never })));
      await run((c) => updateTerms<CasaTerms>(c, ref, { accountingRule: 'CASH' }));
    });
  });

  describe('the status machine', function () {
    it('follows the engine\'s transitions, dates activation and closing, and records each change', async function () {
      const { ref } = await run((c) => openAccount(c, input()));
      const refused = await failure(run((c) => applyEvent(c, ref, { type: 'CLOSE', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'close' })));
      expect(refused.code).to.equal('error.msg.savingsaccount.close.not.allowed');
      const activateEarly = await failure(run((c) => applyEvent(c, ref, { type: 'X', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'activate' })));
      expect(activateEarly.code).to.equal('error.msg.savingsaccount.activate.not.allowed');
      const day = addDays(businessDate, -1);
      await run((c) => applyEvent(c, ref, { type: 'APPROVE', valueDate: day, source: { type: 'TEST', id: 1 }, transition: 'approve' }));
      const active = await run((c) => applyEvent(c, ref, { type: 'ACTIVATE', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'activate' }));
      expect(active.account).to.deep.include({ status: 300, statusDate: businessDate, activatedOn: businessDate });
      const closed = await run((c) => applyEvent(c, ref, { type: 'CLOSE', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'close' }));
      expect(closed.account).to.deep.include({ status: 600, closedOn: businessDate });
      expect((await read((tx) => statusHistory(tx, ref))).map((h) => `${h.fromStatus ?? '-'}>${h.toStatus} ${h.transition} ${h.onDate === day ? 'day' : 'bd'}`)).to.deep.equal([
        '->100 submit bd',
        '100>200 approve day',
        '200>300 activate bd',
        '300>600 close bd'
      ]);
      expect(events.filter((e) => e.type === 'account.status_changed').length).to.equal(3);
    });
  });

  describe('events: components and the ledger move together', function () {
    let ref: AccountRef;
    before(async () => {
      ref = await activeAccount();
    });

    it('moves the component and posts the engine\'s lines on the account\'s dimension', async function () {
      const { balances, entries, account } = await move(ref, '1000');
      expect(balances.get('LEDGER')!.toDb()).to.equal('1000.000000');
      expect(entries).to.have.length(1);
      expect(entries[0]!.lines.map((l) => `${l.side} ${l.glAccountId} ${l.amount.toDb()} ${l.role}`).sort()).to.deep.equal([
        'CREDIT 16 1000.000000 SAVINGS_CONTROL',
        'DEBIT 5 1000.000000 FUND_SOURCE'
      ]);
      const lines = await owner((tx) => tx.query<{ savings_id: string; client_id: string; loan_id: string | null }>('SELECT savings_id, client_id, loan_id FROM journal_line WHERE entry_id = $1', [entries[0]!.id]));
      expect(lines.every((l) => Number(l.savings_id) === ref.id && Number(l.client_id) === 1 && l.loan_id === null)).to.equal(true);
      expect(account.version).to.be.greaterThan(2);
      await move(ref, '-300');
      expect(await ledger(ref)).to.equal('700.000000');
    });

    it('refuses to take a component below zero, and changes nothing', async function () {
      const err = await failure(move(ref, '-700.01'));
      expect(err.code).to.equal('error.msg.savingsaccount.ledger.cannot.be.negative');
      expect(await ledger(ref)).to.equal('700.000000');
    });

    it('refuses a component the engine does not declare (a programming error)', async function () {
      expect((await failure(run((c) => applyEvent(c, ref, { type: 'X', valueDate: businessDate, source: { type: 'TEST', id: 1 }, movements: { PRINCIPAL: ngn('1') } })))).message).to.match(
        /no balance component PRINCIPAL/
      );
    });

    it('posts nothing for a product without accounting, so its statement does not reconcile with the ledger', async function () {
      const off = await activeAccount({ terms: { accountingRule: 'NONE' } });
      const { entries } = await move(off, '50');
      expect(entries).to.deep.equal([]);
      const rec = await read((tx) => reconcileAccount(tx, off));
      expect(rec.ledger.toDb()).to.equal('0.000000');
      expect(rec.matches).to.equal(false);
    });
  });

  describe('holds', function () {
    let ref: AccountRef;
    before(async () => {
      ref = await activeAccount();
      await move(ref, '700');
    });

    it('reserve part of the balance: available drops, and a movement cannot go below the holds', async function () {
      const hold = await run((c) => placeHold(c, ref, { amount: ngn('200'), reason: 'LIEN', reference: 'court-order-7' }));
      expect(hold).to.deep.include({ account: ref, reason: 'LIEN', reference: 'court-order-7', placedOn: businessDate });
      expect(hold.amount.toDb()).to.equal('200.000000');
      expect((await read((tx) => availableBalance(tx, ref, businessDate))).toDb()).to.equal('500.000000');
      const err = await failure(move(ref, '-500.01'));
      expect(err.code).to.equal('error.msg.savingsaccount.insufficient.available.balance');
      await move(ref, '-500');
      expect(await ledger(ref)).to.equal('200.000000');

      const released = await run((c) => releaseHold(c, hold.id));
      expect(released.releasedOn).to.equal(businessDate);
      expect((await failure(run((c) => releaseHold(c, hold.id)))).code).to.equal('error.msg.account.hold.already.released');
      expect((await failure(run((c) => releaseHold(c, 99999)))).code).to.equal('error.msg.account.hold.id.invalid');
      await move(ref, '-200');
      expect(events.map((e) => e.type)).to.include.members(['account.hold_placed', 'account.hold_released']);
    });

    it('keep the engine\'s floor too: a minimum balance, or down to an overdraft limit (FR-SAV-06)', async function () {
      const minimum = await activeAccount({ terms: { accountingRule: 'CASH', minimumBalance: '100' } });
      await move(minimum, '500');
      await run((c) => placeHold(c, minimum, { amount: ngn('50'), reason: 'LIEN' }));
      expect((await read((tx) => availableBalance(tx, minimum, businessDate))).toDb()).to.equal('350.000000');
      expect((await failure(move(minimum, '-350.01'))).code).to.equal('error.msg.savingsaccount.insufficient.available.balance');
      await move(minimum, '-350');
      expect(await ledger(minimum)).to.equal('150.000000');

      const overdraft = await activeAccount({ terms: { accountingRule: 'CASH', overdraftLimit: '1000' } });
      expect((await read((tx) => availableBalance(tx, overdraft, businessDate))).toDb()).to.equal('1000.000000');
      await move(overdraft, '-1000');
      expect(await ledger(overdraft)).to.equal('-1000.000000');
      expect((await failure(move(overdraft, '-0.01'))).code).to.equal('error.msg.savingsaccount.insufficient.available.balance');
      // A hold may exceed what is available (a court lien); the available balance then goes negative.
      await run((c) => placeHold(c, overdraft, { amount: ngn('20'), reason: 'COURT_ORDER' }));
      expect((await read((tx) => availableBalance(tx, overdraft, businessDate))).toDb()).to.equal('-20.000000');
      await move(overdraft, '30');
      expect((await failure(move(overdraft, '-10.01'))).code).to.equal('error.msg.savingsaccount.insufficient.available.balance');
    });

    it('stop holding after their expiry date', async function () {
      await move(ref, '100');
      await run((c) => placeHold(c, ref, { amount: ngn('80'), reason: 'CARD_AUTHORISATION', expiresOn: businessDate }));
      expect((await read((tx) => heldTotal(tx, ref, 'NGN', businessDate))).toDb()).to.equal('80.000000');
      expect((await read((tx) => heldTotal(tx, ref, 'NGN', addDays(businessDate, 1)))).toDb()).to.equal('0.000000');
      expect(await read((tx) => listHolds(tx, ref, { activeOn: addDays(businessDate, 1) }))).to.deep.equal([]);
      expect(await read((tx) => listHolds(tx, ref))).to.have.length(2);
    });

    it('are refused for a kind that takes none, a closed account, a non-positive amount or a past expiry', async function () {
      const td = await run((c) => openAccount(c, input({ kind: 'TERM_DEPOSIT' })));
      expect((await failure(run((c) => placeHold(c, td.ref, { amount: ngn('1'), reason: 'LIEN' })))).code).to.equal('error.msg.fixeddepositaccount.holds.not.supported');
      expect((await failure(run((c) => placeHold(c, ref, { amount: ngn('0'), reason: 'LIEN' })))).code).to.equal('error.msg.savingsaccount.hold.amount.not.positive');
      expect((await failure(run((c) => placeHold(c, ref, { amount: ngn('1'), reason: 'LIEN', expiresOn: addDays(businessDate, -1) })))).code).to.equal(
        'error.msg.savingsaccount.hold.expiry.in.the.past'
      );
      const closing = await activeAccount();
      await run((c) => applyEvent(c, closing, { type: 'CLOSE', valueDate: businessDate, source: { type: 'TEST', id: 1 }, transition: 'close' }));
      expect((await failure(run((c) => placeHold(c, closing, { amount: ngn('1'), reason: 'LIEN' })))).code).to.equal('error.msg.savingsaccount.hold.account.closed');
    });
  });

  describe('statements (closing = ledger balance)', function () {
    it('reads opening, lines with running balances and closing from the ledger', async function () {
      const ref = await activeAccount();
      const day = (n: number) => addDays(businessDate, n);
      await run((c) => applyEvent(c, ref, { type: 'TXN', valueDate: day(-3), source: { type: 'T', id: 1 }, movements: { LEDGER: ngn('500') } }));
      await run((c) => applyEvent(c, ref, { type: 'TXN', valueDate: day(-2), source: { type: 'T', id: 2 }, movements: { LEDGER: ngn('-120.5') } }));
      await run((c) => applyEvent(c, ref, { type: 'TXN', valueDate: day(-1), source: { type: 'T', id: 3 }, movements: { LEDGER: ngn('40') } }));
      await run((c) => applyEvent(c, ref, { type: 'TXN', valueDate: day(0), source: { type: 'T', id: 4 }, movements: { LEDGER: ngn('10') } }));

      const all = await read((tx) => accountStatement(tx, ref));
      expect(all.opening.toDb()).to.equal('0.000000');
      expect(all.lines.map((l) => `${l.entryDate === businessDate ? 'bd' : l.entryDate} ${l.event} ${l.amount.toDb()} ${l.balance.toDb()}`)).to.deep.equal([
        `${day(-3)} DEPOSIT 500.000000 500.000000`,
        `${day(-2)} WITHDRAWAL -120.500000 379.500000`,
        `${day(-1)} DEPOSIT 40.000000 419.500000`,
        'bd DEPOSIT 10.000000 429.500000'
      ]);
      expect(all.closing.toDb()).to.equal(await ledger(ref));

      const window = await read((tx) => accountStatement(tx, ref, { from: day(-2), to: day(-1) }));
      expect(window.opening.toDb()).to.equal('500.000000');
      expect(window.lines.map((l) => l.amount.toDb())).to.deep.equal(['-120.500000', '40.000000']);
      expect(window.closing.toDb()).to.equal('419.500000');
      expect((await read((tx) => reconcileAccount(tx, ref))).matches).to.equal(true);
    });

    it('stays reconciled with the ledger under random deposits and withdrawals, backdated or not', async function () {
      const ref = await activeAccount();
      await fc.assert(
        fc.asyncProperty(fc.array(fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 5_000_000 }), fc.integer({ min: 0, max: 10 })), { minLength: 1, maxLength: 8 }), async (ops) => {
          for (const [deposit, kobo, daysBack] of ops) {
            const amount = ((deposit ? 1 : -1) * kobo) / 100;
            await run((c) =>
              applyEvent(c, ref, { type: 'TXN', valueDate: addDays(businessDate, -daysBack), source: { type: 'T', id: ++source }, movements: { LEDGER: ngn(amount.toFixed(2)) } })
            ).catch((err: CodedError) => {
              // Overdrawing is refused, whole; anything else is a failure.
              if (!/cannot\.be\.negative|insufficient/.test(err.code ?? '')) throw err;
            });
          }
          const rec = await read((tx) => reconcileAccount(tx, ref));
          expect(rec.matches, `${rec.ledger.toDb()} vs ${rec.components.toDb()}`).to.equal(true);
          const statement = await read((tx) => accountStatement(tx, ref));
          const last = statement.lines.at(-1)?.balance ?? statement.opening;
          expect(last.toDb()).to.equal(statement.closing.toDb());
          expect(statement.closing.isNegative()).to.equal(false);
        }),
        { numRuns: 15 }
      );
    });
  });

  describe('the database\'s own rules', function () {
    const asKernel = (sql: string) => withTenantTx({ tenant: TENANT, assumeRole: true }, () => withCapability('kernel', (tx) => tx.execute(sql)));

    it('keeps history append-only, accounts and holds undeletable, kinds read-only', async function () {
      for (const sql of [
        'UPDATE account_status_history SET to_status = 1',
        'DELETE FROM account_status_history',
        'DELETE FROM financial_account',
        'DELETE FROM account_balance',
        'DELETE FROM account_hold',
        "INSERT INTO account_kind VALUES ('SHARES', 'SAVINGS', 'deposits')"
      ]) {
        expect((await failure(asKernel(sql))).message, sql).to.match(/permission denied/);
      }
    });

    it('releases a hold once and changes nothing else about it', async function () {
      expect((await failure(asKernel('UPDATE account_hold SET amount = amount + 1 WHERE released_on IS NULL'))).message).to.match(/only be released/);
      expect((await failure(asKernel('UPDATE account_hold SET released_on = NULL, released_by_command = NULL WHERE released_on IS NOT NULL'))).message).to.match(/only be released/);
    });
  });
});
