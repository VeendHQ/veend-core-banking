/**
 * The posting engine (05-modules/accounting.md FR-ACC-03, FR-ACC-06/07, BR-ACC-01..08; P3): rules and
 * role resolution against real loan products, the closure and date guards, the database's own rules
 * (balanced at commit, append-only, detail accounts, closed periods), reversal, the trial balance kept at
 * zero under random postings, and /glclosures and /journalentries over HTTP.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import fc from 'fast-check';
import request from 'supertest';
import { CHARGE_ROUTES } from '../../../../src/api/fineract/charges.js';
import { GL_ACCOUNT_ROUTES } from '../../../../src/api/fineract/glaccounts.js';
import { GL_CLOSURE_ROUTES } from '../../../../src/api/fineract/glclosures.js';
import { JOURNAL_ENTRY_ROUTES } from '../../../../src/api/fineract/journalentries.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import '../../../../src/capabilities/lending/contract.js';
import { post, reverseEntry, resolveRole, type PostingContext, type PostingRequest } from '../../../../src/kernel/accounting/contract.js';
import { trialBalance } from '../../../../src/kernel/accounting/ledger.js';
import { addDays, readBusinessDate } from '../../../../src/platform/business-date/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { Money } from '../../../../src/platform/money/index.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'alpha';

type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };
type CodedError = { code?: string; message: string };

describe('kernel/accounting posting engine (P3)', function () {
  this.timeout(120000);

  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ actorId: 'admin', tenantKey: TENANT, permissions: permissions.split(',').filter(Boolean) });
    }
    next();
  }

  const app = express()
    .use(express.json())
    .use(
      '/fineract-provider',
      createFineractRouter({
        authenticator: testAuthenticator,
        resources: [
          { path: '/charges', routes: CHARGE_ROUTES },
          { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
          { path: '/glaccounts', routes: GL_ACCOUNT_ROUTES },
          { path: '/glclosures', routes: GL_CLOSURE_ROUTES },
          { path: '/journalentries', routes: JOURNAL_ENTRY_ROUTES }
        ]
      })
    );

  const as = (permissions: string) => {
    const set = (r: request.Test) => r.set('X-Test-Permissions', permissions).set('Fineract-Platform-TenantId', TENANT);
    return {
      get: (path: string) => set(request(app).get(`${API}${path}`)),
      post: (path: string, body: object = {}) => set(request(app).post(`${API}${path}`)).send(body),
      put: (path: string, body: object) => set(request(app).put(`${API}${path}`)).send(body),
      delete: (path: string) => set(request(app).delete(`${API}${path}`))
    };
  };
  const admin = as('ALL_FUNCTIONS');
  const code = (res: request.Response) => (res.body as ErrorBody).userMessageGlobalisationCode;
  const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode;

  /** veend-tenant's GL ids (compat P2). */
  const GL = {
    fundSourceAccountId: 5,
    loanPortfolioAccountId: 9,
    interestOnLoanAccountId: 30,
    incomeFromFeeAccountId: 32,
    incomeFromPenaltyAccountId: 31,
    writeOffAccountId: 24,
    receivableInterestAccountId: 6,
    receivableFeeAccountId: 10,
    receivablePenaltyAccountId: 7,
    transfersInSuspenseAccountId: 8,
    overpaymentLiabilityAccountId: 19,
    incomeFromRecoveryAccountId: 33
  };
  const product = (overrides: object) => ({
    name: 'Salary advance',
    shortName: 'SAL',
    currencyCode: 'NGN',
    digitsAfterDecimal: 2,
    inMultiplesOf: 0,
    principal: 100000,
    numberOfRepayments: 3,
    repaymentEvery: 1,
    repaymentFrequencyType: 2,
    interestRatePerPeriod: 5,
    interestRateFrequencyType: 2,
    interestType: 1,
    amortizationType: 1,
    interestCalculationPeriodType: 1,
    transactionProcessingStrategyId: 1,
    accountingRule: 4,
    ...GL,
    locale: 'en',
    ...overrides
  });

  let businessDate: string;
  let commandId = 1000;
  const ctx = (tx: TxHandle): PostingContext => ({ tx, commandId: ++commandId, businessDate, principal: principal({ tenantKey: TENANT }) });
  /** Post under the tenant's real roles, as a command would. */
  const posting = (requests: PostingRequest[]) => withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => post(ctx(tx), requests));
  const ngn = (amount: string) => Money.of(amount, 'NGN');
  let sourceId = 0;
  const request_ = (overrides: Partial<PostingRequest>): PostingRequest => ({
    event: 'DISBURSEMENT',
    accountingRule: 'ACCRUAL_UPFRONT',
    product: { type: 'LOAN', id: 1 },
    officeId: 1,
    currency: 'NGN',
    valueDate: businessDate,
    loanId: 7,
    clientId: 3,
    parts: [{ part: 'PRINCIPAL', amount: ngn('100000') }],
    source: { type: 'LOAN_TRANSACTION', id: ++sourceId },
    ...overrides
  });
  const linesOf = (entry: { lines: Array<{ glAccountId: number; side: string; amount: Money; role?: string }> }) =>
    entry.lines.map((l) => `${l.side} ${l.glAccountId} ${l.amount.toDb()}${l.role ? ` ${l.role}` : ''}`).sort();
  const failure = async (p: Promise<unknown>): Promise<CodedError> => {
    const err = await p.then(
      () => undefined,
      (e: unknown) => e as CodedError
    );
    expect(err, 'expected a failure').to.not.equal(undefined);
    return err!;
  };
  const owner = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
  const trialBalanceTotals = () =>
    owner(async (tx) => {
      const rows = await trialBalance(tx);
      const [balances] = await tx.query<{ total: string | null; lines: string | null }>(
        `SELECT (SELECT sum(balance) FROM gl_balance) AS total, (SELECT sum(debit - credit) FROM journal_line) AS lines`
      );
      return { rows, balanceTotal: Number(balances!.total ?? 0), lineTotal: Number(balances!.lines ?? 0) };
    });

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: TENANT, name: 'Alpha' });
    businessDate = await withTenantTx(TENANT, (tx) => readBusinessDate(tx));
    await admin
      .post('/charges', { name: 'Service fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 500, chargeTimeType: 1, chargeCalculationType: 1, chargePaymentMode: 0, active: true, locale: 'en' })
      .expect(200);
    // 1: accrual upfront, with a REMITA (3) fund source of 11 and charge 1's income in 34.
    await admin
      .post(
        '/loanproducts',
        product({
          charges: [{ id: 1 }],
          paymentChannelToFundSourceMappings: [{ paymentTypeId: 3, fundSourceAccountId: 11 }],
          feeToIncomeAccountMappings: [{ chargeId: 1, incomeAccountId: 34 }]
        })
      )
      .expect(200);
    // 2: cash based (no receivables); 3: no accounting.
    await admin.post('/loanproducts', product({ name: 'Cash loan', shortName: 'CSH', accountingRule: 2, receivableInterestAccountId: undefined, receivableFeeAccountId: undefined, receivablePenaltyAccountId: undefined })).expect(200);
    const none = Object.fromEntries(Object.keys(GL).map((k) => [k, undefined]));
    await admin.post('/loanproducts', product({ name: 'Off book', shortName: 'OFF', accountingRule: 1, ...none })).expect(200);
    // GIRO (2) clears through account 12.
    await owner((tx) => tx.execute('UPDATE payment_type SET clearing_gl_account_id = 12 WHERE id = 2'));
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('rules and role resolution (FR-ACC-03, BR-ACC-04)', function () {
    it('seeds the posting matrix for the three accounting rules', async function () {
      const rows = await owner((tx) => tx.query<{ accounting_rule: string; n: string }>('SELECT accounting_rule, count(*) AS n FROM posting_rule GROUP BY 1 ORDER BY 1'));
      // Kernel migration 0008 adds REPAYMENT_ADJUSTMENT, the mirror of REPAYMENT's five parts, to each; 0011 the four
      // interest-in-suspense events to the accrual rules.
      expect(rows.map((r) => `${r.accounting_rule}:${r.n}`)).to.deep.equal(['ACCRUAL_PERIODIC:31', 'ACCRUAL_UPFRONT:31', 'CASH:15']);
      const mirrored = await owner((tx) =>
        tx.query<{ n: string }>(
          `SELECT count(*) AS n FROM posting_rule a JOIN posting_rule r
              ON r.accounting_rule = a.accounting_rule AND r.part = a.part AND r.event = 'REPAYMENT'
           WHERE a.event = 'REPAYMENT_ADJUSTMENT' AND a.debit_role = r.credit_role AND a.credit_role = r.debit_role`
        )
      );
      expect(Number(mirrored[0]!.n)).to.equal(15);
    });

    it('books a disbursement to the loan portfolio from the fund source', async function () {
      const [entry] = await posting([request_({})]);
      expect(entry!.transactionRef).to.equal(`L${sourceId}`);
      expect(linesOf(entry!)).to.deep.equal(['CREDIT 5 100000.000000 FUND_SOURCE', 'DEBIT 9 100000.000000 LOAN_PORTFOLIO']);
    });

    it('resolves FUND_SOURCE by the product\'s payment-type mapping, then the payment type\'s clearing account, then the default', async function () {
      const [remita] = await posting([request_({ paymentTypeId: 3 })]);
      const [giro] = await posting([request_({ paymentTypeId: 2 })]);
      const [manual] = await posting([request_({ paymentTypeId: 1 })]);
      expect(remita!.lines.find((l) => l.side === 'CREDIT')!.glAccountId).to.equal(11);
      expect(giro!.lines.find((l) => l.side === 'CREDIT')!.glAccountId).to.equal(12);
      expect(manual!.lines.find((l) => l.side === 'CREDIT')!.glAccountId).to.equal(5);
    });

    it('resolves in BR-ACC-04 order (pure)', function () {
      const mappings = [
        { role: 'FUND_SOURCE', glAccountId: 1 },
        { role: 'FUND_SOURCE', glAccountId: 2, paymentTypeId: 9 },
        { role: 'FUND_SOURCE', glAccountId: 3, paymentTypeId: 9, chargeId: 4 },
        { role: 'FUND_SOURCE', glAccountId: 5, chargeId: 4 }
      ];
      expect(resolveRole(mappings, 'FUND_SOURCE', { paymentTypeId: 9, chargeId: 4 })).to.equal(3);
      expect(resolveRole(mappings, 'FUND_SOURCE', { paymentTypeId: 9 })).to.equal(2);
      expect(resolveRole(mappings, 'FUND_SOURCE', { paymentTypeId: 8, chargeId: 4, clearingGlAccountId: 6 })).to.equal(6);
      expect(resolveRole(mappings, 'FUND_SOURCE', { paymentTypeId: 8, chargeId: 4 })).to.equal(5);
      expect(resolveRole(mappings, 'FUND_SOURCE', {})).to.equal(1);
      expect(resolveRole(mappings, 'LOAN_PORTFOLIO', {})).to.equal(undefined);
    });

    it('books a charge to its own income account when the product maps one', async function () {
      const [mapped] = await posting([request_({ event: 'FEE_AT_DISBURSEMENT', parts: [{ part: 'FEE', amount: ngn('500'), chargeId: 1 }] })]);
      const [plain] = await posting([request_({ event: 'FEE_AT_DISBURSEMENT', parts: [{ part: 'FEE', amount: ngn('500') }] })]);
      expect(linesOf(mapped!)).to.deep.equal(['CREDIT 34 500.000000 INCOME_FROM_FEES', 'DEBIT 5 500.000000 FUND_SOURCE']);
      expect(linesOf(plain!)).to.deep.equal(['CREDIT 32 500.000000 INCOME_FROM_FEES', 'DEBIT 5 500.000000 FUND_SOURCE']);
    });

    it('splits a repayment by part and debits the fund source once', async function () {
      const [entry] = await posting([
        request_({
          event: 'REPAYMENT',
          parts: [
            { part: 'PRINCIPAL', amount: ngn('1000') },
            { part: 'INTEREST', amount: ngn('200.5') },
            { part: 'FEE', amount: ngn('50') },
            { part: 'PENALTY', amount: ngn('10') },
            { part: 'OVERPAYMENT', amount: ngn('5') },
            { part: 'TOTAL', amount: ngn('0') }
          ]
        })
      ]);
      expect(linesOf(entry!)).to.deep.equal([
        'CREDIT 10 50.000000 FEES_RECEIVABLE',
        'CREDIT 19 5.000000 OVERPAYMENT',
        'CREDIT 6 200.500000 INTEREST_RECEIVABLE',
        'CREDIT 7 10.000000 PENALTIES_RECEIVABLE',
        'CREDIT 9 1000.000000 LOAN_PORTFOLIO',
        'DEBIT 5 1265.500000 FUND_SOURCE'
      ]);
    });

    it('recognises income on repayment under cash accounting, and books nothing a cash book does not carry', async function () {
      const cash = { product: { type: 'LOAN', id: 2 }, accountingRule: 'CASH' as const };
      const [repayment] = await posting([request_({ ...cash, event: 'REPAYMENT', parts: [{ part: 'INTEREST', amount: ngn('300') }] })]);
      expect(linesOf(repayment!)).to.deep.equal(['CREDIT 30 300.000000 INTEREST_ON_LOANS', 'DEBIT 5 300.000000 FUND_SOURCE']);
      expect(await posting([request_({ ...cash, event: 'WAIVE_INTEREST', parts: [{ part: 'INTEREST', amount: ngn('300') }] })])).to.deep.equal([]);
      const [writeoff] = await posting([
        request_({ ...cash, event: 'WRITEOFF', parts: [{ part: 'PRINCIPAL', amount: ngn('700') }, { part: 'INTEREST', amount: ngn('40') }] })
      ]);
      expect(linesOf(writeoff!)).to.deep.equal(['CREDIT 9 700.000000 LOAN_PORTFOLIO', 'DEBIT 24 700.000000 LOSSES_WRITTEN_OFF']);
    });

    it('posts nothing for a product without accounting', async function () {
      expect(await posting([request_({ product: { type: 'LOAN', id: 3 }, accountingRule: 'NONE' })])).to.deep.equal([]);
    });

    it('fails the command when a role has no mapping, rather than posting to suspense', async function () {
      const err = await failure(posting([request_({ product: { type: 'LOAN', id: 2 }, event: 'ACCRUAL', parts: [{ part: 'INTEREST', amount: ngn('10') }] })]));
      expect(err.code).to.equal('error.msg.productToAccountMapping.not.found');
    });
  });

  describe('guards', function () {
    it('refuses a future date', async function () {
      const err = await failure(posting([request_({ valueDate: addDays(businessDate, 1) })]));
      expect(err.code).to.equal('error.msg.glJournalEntry.invalid.future.date');
    });

    it('refuses an event no posting rule knows (a programming error), but books nothing for one this rule does not post', async function () {
      expect((await failure(posting([request_({ event: 'DISBURSMENT' })]))).message).to.match(/No posting rule exists for event DISBURSMENT/);
      expect((await failure(posting([request_({ event: 'disbursement' })]))).message).to.match(/upper-case/);
    });

    it('refuses a disabled account', async function () {
      await owner((tx) => tx.execute('UPDATE gl_account SET disabled = true WHERE id = 11'));
      try {
        const err = await failure(posting([request_({ paymentTypeId: 3 })]));
        expect(err.code).to.equal('error.msg.glJournalEntry.invalid.account.disabled');
      } finally {
        await owner((tx) => tx.execute('UPDATE gl_account SET disabled = false WHERE id = 11'));
      }
    });
  });

  describe('the database\'s own rules (BR-ACC-01..03, BR-ACC-05)', function () {
    const asKernel = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx({ tenant: TENANT, assumeRole: true }, () => withCapability('kernel', fn));
    const insertEntry = (tx: TxHandle, date = businessDate) =>
      tx
        .query<{ id: string }>(
          `INSERT INTO journal_entry (transaction_ref, entry_date, value_date, submitted_on_date, office_id, currency_code, event, source_type, command_id, created_by)
           VALUES ('X1', $1, $1, $1, 1, 'NGN', 'TEST', 'TEST', 1, 'test') RETURNING id`,
          [date]
        )
        .then(([r]) => r!.id);

    it('refuses an unbalanced entry at commit', async function () {
      const before = await owner((tx) => tx.query<{ n: string }>('SELECT count(*) AS n FROM journal_entry'));
      const err = await failure(
        asKernel(async (tx) => {
          const id = await insertEntry(tx);
          await tx.execute('INSERT INTO journal_line (entry_id, gl_account_id, debit) VALUES ($1, 9, 100)', [id]);
          await tx.execute('INSERT INTO journal_line (entry_id, gl_account_id, credit) VALUES ($1, 5, 99.99)', [id]);
        })
      );
      expect(err.message).to.match(/not balanced/);
      const afterRows = await owner((tx) => tx.query<{ n: string }>('SELECT count(*) AS n FROM journal_entry'));
      expect(afterRows[0]!.n).to.equal(before[0]!.n);
    });

    it('refuses an entry with one side only, or no lines', async function () {
      expect((await failure(asKernel((tx) => insertEntry(tx)))).message).to.match(/at least one debit and one credit/);
    });

    it('refuses lines on header accounts', async function () {
      const err = await failure(
        asKernel(async (tx) => {
          const id = await insertEntry(tx);
          await tx.execute('INSERT INTO journal_line (entry_id, gl_account_id, debit) VALUES ($1, 1, 1)', [id]);
        })
      );
      expect(err.message).to.match(/header account/);
    });

    it('keeps the ledger append-only and gl_balance out of the application\'s reach', async function () {
      for (const sql of ['UPDATE journal_line SET debit = debit', 'DELETE FROM journal_entry', "INSERT INTO gl_balance VALUES (5, 1, 'NGN', 0, 1)", 'UPDATE gl_balance SET balance = 0', 'DELETE FROM posting_rule']) {
        const err = await failure(asKernel((tx) => tx.execute(sql)));
        expect(err.message, sql).to.match(/permission denied/);
        const lending = await failure(withTenantTx({ tenant: TENANT, assumeRole: true }, () => withCapability('lending', (tx) => tx.execute(sql))));
        expect(lending.message, `lending: ${sql}`).to.match(/permission denied/);
      }
    });

    it('keeps gl_balance equal to the lines, debit-positive, and the trial balance at zero', async function () {
      const { rows, balanceTotal, lineTotal } = await trialBalanceTotals();
      expect(balanceTotal).to.equal(0);
      expect(lineTotal).to.equal(0);
      const perAccount = await owner((tx) =>
        tx.query<{ id: string; ledger: string; balance: string }>(
          `SELECT l.gl_account_id AS id, sum(l.debit - l.credit) AS ledger, (SELECT sum(balance) FROM gl_balance b WHERE b.gl_account_id = l.gl_account_id) AS balance
             FROM journal_line l GROUP BY l.gl_account_id`
        )
      );
      for (const r of perAccount) expect(Number(r.balance), `account ${r.id}`).to.equal(Number(r.ledger));
      expect(rows.find((r) => r.glAccountId === 9)!.balance.startsWith('-')).to.equal(false);
      expect(rows.find((r) => r.glAccountId === 5)!.balance.startsWith('-')).to.equal(true);
    });
  });

  describe('reversal (BR-ACC-03)', function () {
    it('mirrors the original on the same accounts, once', async function () {
      const [original] = await posting([request_({ paymentTypeId: 3 })]);
      // Today's mapping changes; the reversal still uses the original's accounts.
      const reversal = await withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => reverseEntry(ctx(tx), original!.id));
      expect(reversal.transactionRef).to.equal(original!.transactionRef);
      expect(linesOf(reversal)).to.deep.equal(['CREDIT 9 100000.000000 LOAN_PORTFOLIO', 'DEBIT 11 100000.000000 FUND_SOURCE']);
      const again = await failure(withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => reverseEntry(ctx(tx), original!.id)));
      expect(again.code).to.equal('error.msg.glJournalEntry.already.reversed');
      const ofReversal = await failure(withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => reverseEntry(ctx(tx), reversal.id)));
      expect(ofReversal.code).to.equal('error.msg.glJournalEntry.already.reversed');
      const missing = await failure(withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => reverseEntry(ctx(tx), 999999)));
      expect(missing.code).to.equal('error.msg.journalEntries.id.invalid');
    });
  });

  describe('trial balance property (BR-ACC-08)', function () {
    it('stays at zero, and gl_balance stays equal to the lines, under random postings', async function () {
      const part = fc.record({
        part: fc.constantFrom('PRINCIPAL' as const, 'INTEREST' as const, 'FEE' as const, 'PENALTY' as const, 'OVERPAYMENT' as const, 'TOTAL' as const),
        kobo: fc.integer({ min: 0, max: 50_000_000 })
      });
      const posting_ = fc.record({
        event: fc.constantFrom(
          'DISBURSEMENT' as const,
          'FEE_AT_DISBURSEMENT' as const,
          'ACCRUAL' as const,
          'ACCRUAL_ADJUSTMENT' as const,
          'REPAYMENT' as const,
          'WAIVE_INTEREST' as const,
          'WAIVE_CHARGE' as const,
          'WRITEOFF' as const,
          'RECOVERY' as const,
          'REFUND' as const
        ),
        cash: fc.boolean(),
        paymentTypeId: fc.constantFrom(undefined, 1, 2, 3),
        daysBack: fc.integer({ min: 0, max: 30 }),
        parts: fc.array(part, { minLength: 1, maxLength: 4 })
      });
      await fc.assert(
        fc.asyncProperty(fc.array(posting_, { minLength: 1, maxLength: 5 }), async (batch) => {
          await posting(
            batch.map((b) =>
              request_({
                event: b.event,
                accountingRule: b.cash ? 'CASH' : 'ACCRUAL_UPFRONT',
                product: { type: 'LOAN', id: b.cash ? 2 : 1 },
                paymentTypeId: b.paymentTypeId,
                valueDate: addDays(businessDate, -b.daysBack),
                parts: b.parts.map((p) => ({ part: p.part, amount: ngn((p.kobo / 100).toFixed(2)) }))
              })
            )
          );
          const { balanceTotal, lineTotal, rows } = await trialBalanceTotals();
          expect(balanceTotal).to.equal(0);
          expect(lineTotal).to.equal(0);
          const tb = rows.reduce((sum, r) => sum + BigInt(r.balance.replace('.', '')), 0n);
          expect(tb).to.equal(0n);
        }),
        { numRuns: 20 }
      );
    });
  });

  describe('/glclosures (FR-ACC-06, BR-ACC-07)', function () {
    const closure = (closingDate: string, comments?: string) => ({ officeId: 1, closingDate, dateFormat: 'yyyy-MM-dd', locale: 'en', ...(comments ? { comments } : {}) });

    it('closes a period: postings on or before it are refused, after it accepted', async function () {
      const closeOn = addDays(businessDate, -20);
      const [old] = await posting([request_({ valueDate: addDays(businessDate, -25) })]);
      const created = await admin.post('/glclosures', closure(closeOn, 'Month end')).expect(200);
      expect(created.body).to.deep.equal({ resourceId: 1, officeId: 1 });

      const onIt = await failure(posting([request_({ valueDate: closeOn })]));
      expect(onIt.code).to.equal('error.msg.glJournalEntry.invalid.accounting.closed');
      expect((await posting([request_({ valueDate: addDays(closeOn, 1) })])).length).to.equal(1);

      // The database refuses it too.
      const direct = await failure(
        withTenantTx({ tenant: TENANT, assumeRole: true }, () =>
          withCapability('kernel', (tx) =>
            tx.execute(
              `INSERT INTO journal_entry (transaction_ref, entry_date, value_date, submitted_on_date, office_id, currency_code, event, source_type, command_id, created_by)
               VALUES ('X', $1, $1, $1, 1, 'NGN', 'TEST', 'TEST', 1, 'test')`,
              [closeOn]
            )
          )
        )
      );
      expect(direct.message).to.match(/closed for accounting/);

      // A reversal of an entry in the closed period is dated the first open day, keeping its value date.
      const reversal = await withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => reverseEntry(ctx(tx), old!.id));
      expect(reversal.entryDate).to.equal(addDays(closeOn, 1));
      const [row] = await owner((tx) => tx.query<{ value_date: string }>("SELECT to_char(value_date, 'YYYY-MM-DD') AS value_date FROM journal_entry WHERE id = $1", [reversal.id]));
      expect(row!.value_date).to.equal(addDays(businessDate, -25));
    });

    it('serves closures in Fineract\'s shape, latest first', async function () {
      await admin.post('/glclosures', closure(addDays(businessDate, -10))).expect(200);
      const list = (await admin.get('/glclosures?officeId=1').expect(200)).body as Array<Record<string, unknown>>;
      expect(list.map((c) => c.id)).to.deep.equal([2, 1]);
      const [y, m, d] = addDays(businessDate, -20).split('-').map(Number);
      const one = (await admin.get('/glclosures/1').expect(200)).body;
      expect(one).to.deep.include({ id: 1, officeId: 1, officeName: 'Head Office', closingDate: [y, m, d], deleted: false, comments: 'Month end', createdByUsername: 'SERVICE:admin' });
      expect(Object.keys(one)).to.include.members(['createdDate', 'lastUpdatedDate', 'lastUpdatedByUsername']);
      const template = (await admin.get('/glclosures/1?template=true').expect(200)).body;
      expect(template.allowedOffices.map((o: { name: string }) => o.name)).to.deep.equal(['Head Office']);
      expect((await admin.get('/glclosures?officeId=99').expect(200)).body).to.deep.equal([]);
    });

    it('refuses a future date, a date before the latest closure, and a duplicate', async function () {
      expect(firstCode(await admin.post('/glclosures', closure(addDays(businessDate, 1))).expect(403))).to.equal('error.msg.glclosure.invalid.future.date');
      expect(firstCode(await admin.post('/glclosures', closure(addDays(businessDate, -15))).expect(403))).to.equal('error.msg.glclosure.invalid.accounting.closed');
      expect(code(await admin.post('/glclosures', closure(addDays(businessDate, -10))).expect(403))).to.match(/^error\.msg\.glclosure/);
      expect(firstCode(await admin.post('/glclosures', { ...closure(addDays(businessDate, -5)), officeId: 99 }).expect(404))).to.equal('error.msg.office.id.invalid');
      const blank = await admin.post('/glclosures', { officeId: 1 }).expect(400);
      expect((blank.body as ErrorBody).errors?.map((e) => e.parameterName)).to.deep.equal(['closingDate']);
    });

    it('updates only the comments', async function () {
      const res = await admin.put('/glclosures/1', { comments: 'Audited', closingDate: '2000-01-01', dateFormat: 'yyyy-MM-dd', locale: 'en' }).expect(200);
      expect(res.body).to.deep.equal({ resourceId: 1, officeId: 1, changes: { comments: 'Audited' } });
      expect((await admin.get('/glclosures/1').expect(200)).body.closingDate).to.deep.equal(addDays(businessDate, -20).split('-').map(Number));
    });

    it('deletes only the latest closure, which reopens the period', async function () {
      expect(firstCode(await admin.delete('/glclosures/1').expect(403))).to.equal('error.msg.glclosure.invalid.delete');
      await admin.delete('/glclosures/2').expect(200);
      expect(firstCode(await admin.get('/glclosures/2').expect(404))).to.equal('error.msg.glclosure.id.invalid');
      expect((await admin.get('/glclosures').expect(200)).body.map((c: { id: number }) => c.id)).to.deep.equal([1]);
      expect((await posting([request_({ valueDate: addDays(businessDate, -10) })])).length).to.equal(1);
      // The deleted closure is kept, flagged, and the database will not undelete it.
      const undelete = await failure(
        withTenantTx({ tenant: TENANT, assumeRole: true }, () => withCapability('kernel', (tx) => tx.execute('UPDATE gl_closure SET deleted = false WHERE id = 2')))
      );
      expect(undelete.message).to.match(/stays deleted/);
    });

    it('needs the closure permissions', async function () {
      await as('READ_GLACCOUNT').get('/glclosures').expect(403);
      await as('READ_GLCLOSURE').post('/glclosures', closure(businessDate)).expect(403);
    });
  });

  describe('/journalentries (FR-ACC-07)', function () {
    it('lists lines in Fineract\'s shape, by transaction id', async function () {
      const [entry] = await posting([request_({ event: 'REPAYMENT', parts: [{ part: 'PRINCIPAL', amount: ngn('250') }, { part: 'INTEREST', amount: ngn('25') }] })]);
      const res = (await admin.get(`/journalentries?transactionId=${entry!.transactionRef}`).expect(200)).body;
      expect(res.totalFilteredRecords).to.equal(3);
      const debit = res.pageItems.find((l: { entryType: { value: string } }) => l.entryType.value === 'DEBIT');
      expect(debit).to.deep.include({
        officeId: 1,
        officeName: 'Head Office',
        glAccountId: 5,
        glAccountCode: '11100',
        glAccountType: { id: 1, code: 'accountType.asset', value: 'ASSET' },
        entryType: { id: 2, code: 'journalEntryType.debit', value: 'DEBIT' },
        amount: 275,
        transactionId: entry!.transactionRef,
        manualEntry: false,
        entityType: { id: 1, code: 'portfolioProductType.loan', value: 'LOAN' },
        entityId: 7,
        reversed: false,
        runningBalanceComputed: false
      });
      expect(debit.currency).to.deep.include({ code: 'NGN', decimalPlaces: 2 });
      expect(debit.transactionDate).to.deep.equal(businessDate.split('-').map(Number));
    });

    it('filters, pages and orders', async function () {
      const all = (await admin.get('/journalentries?glAccountId=9&limit=1000').expect(200)).body;
      expect(all.pageItems.every((l: { glAccountId: number }) => l.glAccountId === 9)).to.equal(true);
      const page = (await admin.get('/journalentries?glAccountId=9&offset=1&limit=2&orderBy=id&sortOrder=DESC').expect(200)).body;
      expect(page.totalFilteredRecords).to.equal(all.totalFilteredRecords);
      const ids = all.pageItems.map((l: { id: number }) => l.id).sort((a: number, b: number) => b - a);
      expect(page.pageItems.map((l: { id: number }) => l.id)).to.deep.equal(ids.slice(1, 3));
      const dated = (await admin.get(`/journalentries?fromDate=${businessDate}&toDate=${businessDate}&dateFormat=yyyy-MM-dd&locale=en&limit=1000`).expect(200)).body;
      expect(dated.pageItems.every((l: { transactionDate: number[] }) => l.transactionDate.join('-') === businessDate.split('-').map(Number).join('-'))).to.equal(true);
      expect((await admin.get('/journalentries?loanId=7&limit=1').expect(200)).body.totalFilteredRecords).to.be.greaterThan(0);
      expect((await admin.get('/journalentries?savingsId=7').expect(200)).body).to.deep.equal({ totalFilteredRecords: 0, pageItems: [] });
      expect((await admin.get('/journalentries?manualEntriesOnly=true').expect(200)).body.totalFilteredRecords).to.equal(0);
      await admin.get('/journalentries?limit=0').expect(400);
      await admin.get('/journalentries?orderBy=amount').expect(400);
    });

    it('flags both sides of a reversal as reversed', async function () {
      const [entry] = await posting([request_({})]);
      await withTenantTx({ tenant: TENANT, assumeRole: true }, (tx) => reverseEntry(ctx(tx), entry!.id));
      const lines = (await admin.get(`/journalentries?transactionId=${entry!.transactionRef}`).expect(200)).body.pageItems;
      expect(lines.length).to.equal(4);
      expect(lines.every((l: { reversed: boolean }) => l.reversed)).to.equal(true);
    });

    it('computes running balances in each account\'s natural sign', async function () {
      const all = (await admin.get('/journalentries?glAccountId=19&runningBalance=true&limit=1000').expect(200)).body.pageItems as Array<{
        amount: number;
        entryType: { value: string };
        organizationRunningBalance: number;
        officeRunningBalance: number;
        runningBalanceComputed: boolean;
      }>;
      let running = 0;
      for (const l of all) {
        running += l.entryType.value === 'CREDIT' ? l.amount : -l.amount; // a liability grows by credits
        expect(l.organizationRunningBalance).to.be.closeTo(running, 0.000001);
        expect(l.officeRunningBalance).to.equal(l.organizationRunningBalance);
        expect(l.runningBalanceComputed).to.equal(true);
      }
      const accounts = (await admin.get('/glaccounts?fetchRunningBalance=true').expect(200)).body as Array<{ id: number; organizationRunningBalance: number }>;
      expect(accounts.find((a) => a.id === 19)!.organizationRunningBalance).to.be.closeTo(running, 0.000001);
      expect(accounts.find((a) => a.id === 26)!.organizationRunningBalance).to.equal(0);
    });

    it('serves one line, and 404 for an unknown one', async function () {
      const first = (await admin.get('/journalentries?limit=1').expect(200)).body.pageItems[0];
      expect((await admin.get(`/journalentries/${first.id}`).expect(200)).body).to.deep.equal(first);
      expect(firstCode(await admin.get('/journalentries/999999').expect(404))).to.equal('error.msg.journalEntries.id.invalid');
      await as('READ_GLACCOUNT').get('/journalentries').expect(403);
    });
  });

  describe('the chart of accounts once entries exist (BR-ACC-06)', function () {
    it('will not delete, retype or re-use an account with entries, nor disable one with a balance', async function () {
      // 13 (Prepayments) is unmapped: give it entries through a manual-style posting by the owner.
      await owner(async (tx) => {
        const [e] = await tx.query<{ id: string }>(
          `INSERT INTO journal_entry (transaction_ref, entry_date, value_date, submitted_on_date, office_id, currency_code, event, source_type, manual, command_id, created_by)
           VALUES ('M1', $1, $1, $1, 1, 'NGN', 'MANUAL', 'MANUAL', true, 1, 'test') RETURNING id`,
          [businessDate]
        );
        await tx.execute('INSERT INTO journal_line (entry_id, gl_account_id, debit) VALUES ($1, 13, 40)', [e!.id]);
        await tx.execute('INSERT INTO journal_line (entry_id, gl_account_id, credit) VALUES ($1, 28, 40)', [e!.id]);
      });
      expect(firstCode(await admin.delete('/glaccounts/13').expect(403))).to.equal('error.msg.glaccount.glcode.invalid.delete.transactions.logged');
      expect(firstCode(await admin.put('/glaccounts/13', { usage: 2 }).expect(403))).to.equal('error.msg.glaccount.glcode.invalid.update.transactions.logged');
      expect(firstCode(await admin.put('/glaccounts/13', { disabled: true }).expect(403))).to.equal('error.msg.glaccount.invalid.disable.balance.not.zero');
      // Unused, zero-balance accounts are unaffected.
      await admin.put('/glaccounts/27', { disabled: true }).expect(200);
      await admin.put('/glaccounts/27', { disabled: false }).expect(200);
    });
  });
});
