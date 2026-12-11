/**
 * The G3 end-to-end scenario suite (06-roadmap.md §P3, "G3 exit"): loans driven through the Fineract API
 * as veend-tenant and operations staff drive them (book → partial → late → reversal → payoff, and the
 * overpayment, write-off, backdating and accounting-rule paths), with the business date moving forward as
 * time passes. After every step the books are checked:
 *
 * - the trial balance is zero and every journal entry balances;
 * - every reversal entry mirrors the entry it reverses, line for line;
 * - the loan's statement (LOAN_PORTFOLIO) equals its principal component (kernel reconciliation);
 * - the kernel's components equal what `GET /loans/{id}` reports outstanding, and the ledger's receivable
 *   and overpayment roles equal those components under the product's accounting rule;
 * - the schedule's periods add up to the summary's total outstanding;
 * - the step's own figures, worked out by hand in the comments.
 *
 * Each step's evidence (business date, request, response, the journal entries it posted, the loan after)
 * is written to `$G3_EVIDENCE_DIR/<scenario>.json` when that variable is set, for the finance sign-off of
 * the posting matrix (qa-uat.md §3). Golden equality with Fineract waits for the fixtures (ADR-009, D12).
 *
 * The product is veend-tenant's: ₦100,000 over 3 months at 5% a month flat, a ₦500 fee at disbursement and
 * a 2% instalment fee. Each instalment owes principal 33,333.33 / 33,333.33 / 33,333.34, interest 5,000 and
 * fee 666.67: 39,000.00, 39,000.00 and 39,000.01, 117,000.01 in all. Repayments allocate per instalment,
 * oldest first: penalties, fees, interest, principal.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../src/api/fineract/batches.js';
import { BUSINESS_DATE_ROUTES } from '../../../src/api/fineract/businessdate.js';
import { CHARGE_ROUTES } from '../../../src/api/fineract/charges.js';
import { CLIENT_ROUTES } from '../../../src/api/fineract/clients.js';
import { CONFIGURATION_ROUTES } from '../../../src/api/fineract/configurations.js';
import { LOAN_PRODUCT_ROUTES } from '../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../src/api/fineract/loans.js';
import { MAKERCHECKER_ROUTES } from '../../../src/api/fineract/makercheckers.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { readAccountBalances, readReconciliation } from '../../../src/kernel/account/contract.js';
import { readBusinessDate } from '../../../src/platform/business-date/index.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { principal } from '../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'gthree';
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };

type Rule = 'CASH' | 'ACCRUAL_PERIODIC' | 'ACCRUAL_UPFRONT';
type Period = { period?: number; dueDate: number[]; totalOutstandingForPeriod: number };
type ErrorBody = { errors?: Array<{ userMessageGlobalisationCode: string }> };
interface Evidence {
  step: string;
  businessDate: string;
  request?: unknown;
  response?: unknown;
  entries: unknown[];
  loan: { status: number; principalOutstanding: number; totalOutstanding: number; totalOverdue: number };
}

const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const iso = (d: number[]) => `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;
const kobo = (n: number | undefined) => Math.round((n ?? 0) * 100);

describe('G3 end-to-end loan scenarios (P3 exit)', function () {
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ tenantKey: TENANT, actorType: req.get('X-Test-Actor-Type') === 'PLATFORM' ? 'PLATFORM' : 'SERVICE', actorId: req.get('X-Test-Actor') ?? 'veend', permissions: permissions.split(',').filter(Boolean), via: req.get('X-Test-Via') === 'BASIC' ? 'BASIC' : 'BEARER' });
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
          { path: '/businessdate', routes: BUSINESS_DATE_ROUTES },
          { path: '/charges', routes: CHARGE_ROUTES },
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/configurations', routes: CONFIGURATION_ROUTES },
          { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
          { path: '/loans', routes: LOAN_ROUTES },
          { path: '/makercheckers', routes: MAKERCHECKER_ROUTES },
          { path: '/batches', routes: BATCH_ROUTES }
        ]
      })
    );

  const as = (permissions: string, via: 'BASIC' | 'BEARER' = 'BEARER', actor = 'veend') => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).set('X-Test-Actor', actor),
    post: (path: string, body: object = {}, idempotencyKey?: string) => {
      const req = request(app).post(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).set('X-Test-Actor', actor);
      return (idempotencyKey ? req.set('Idempotency-Key', idempotencyKey) : req).send(body);
    }
  });
  /** Bearer callers send their own Idempotency-Key; Basic callers (veend-tenant) get one derived. */
  let keys = 0;
  const keyFor = (via: 'BASIC' | 'BEARER') => (via === 'BEARER' ? `g3-${++keys}` : undefined);
  const admin = as('ALL_FUNCTIONS');
  /** Time passes: only a platform administrator may move the business date more than a day past today. */
  const moveBusinessDate = (date: string) =>
    request(app)
      .post(`${API}/businessdate`)
      .set('X-Test-Permissions', 'UPDATE_BUSINESS_DATE,PLATFORM_ADMIN')
      .set('X-Test-Actor-Type', 'PLATFORM')
      .set('X-Test-Actor', 'platform-admin')
      .send({ type: 'BUSINESS_DATE', date, ...dated });
  /** veend-tenant: Basic auth, its service role stored for held commands. */
  const veend = Object.assign(as('ALL_FUNCTIONS', 'BASIC'), { via: 'BASIC' as const });
  /** Operations staff: write-offs, recoveries and their undoing, with a stored role for held commands. */
  const ops = Object.assign(as('WRITEOFF_LOAN,UNDOWRITEOFF_LOAN,RECOVERYPAYMENT_LOAN,ADJUST_LOAN,READ_LOAN', 'BEARER', 'ops'), { via: 'BEARER' as const });
  const checker = as('ADJUST_LOAN_CHECKER,UNDOWRITEOFF_LOAN_CHECKER,READ_LOAN', 'BEARER', 'checker');
  const reader = as('READ_LOAN');
  const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode;

  const owner = <T>(fn: (tx: TxHandle) => Promise<T>) => withTenantTx(TENANT, () => withCapability('kernel', fn));
  let clientId: number;

  // ------------------------------------------------------------------------------------------ the books

  /** Each role's net debit on the loan's ledger lines. */
  const roles = (loanId: number) =>
    owner(async (tx) => {
      const rows = await tx.query<{ role: string; net: string }>('SELECT role, sum(debit - credit)::text AS net FROM journal_line WHERE loan_id = $1 GROUP BY role', [loanId]);
      return Object.fromEntries(rows.map((r) => [r.role, Number(r.net)])) as Record<string, number>;
    });
  const lastEntryId = () => owner(async (tx) => Number((await tx.query<{ id: string }>('SELECT coalesce(max(id), 0)::text AS id FROM journal_entry'))[0]!.id));
  const entriesAfter = (id: number) =>
    owner((tx) =>
      tx.query(
        `SELECT e.id, e.event, to_char(e.entry_date, 'YYYY-MM-DD') AS date, e.source_type, e.source_id, e.reverses_entry_id,
                json_agg(json_build_object('role', l.role, 'glCode', g.gl_code, 'debit', l.debit::numeric(19,2), 'credit', l.credit::numeric(19,2)) ORDER BY l.id) AS lines
           FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id JOIN gl_account g ON g.id = l.gl_account_id
          WHERE e.id > $1 GROUP BY e.id ORDER BY e.id`,
        [id]
      )
    );
  const loan = async (id: number) => (await reader.get(`/loans/${id}?associations=all`).expect(200)).body;

  /** The invariants every step must keep (see the file comment). */
  async function booksHold(id: number, rule: Rule, step: string): Promise<void> {
    const ledger = await owner(async (tx) => {
      const [tb] = await tx.query<{ total: string }>('SELECT coalesce(sum(debit - credit), 0)::text AS total FROM journal_line');
      const unbalanced = await tx.query('SELECT entry_id FROM journal_line GROUP BY entry_id HAVING sum(debit) <> sum(credit)');
      const unmirrored = await tx.query(
        `SELECT r.id FROM journal_entry r
          WHERE r.reverses_entry_id IS NOT NULL AND EXISTS (
            (SELECT gl_account_id, role, loan_id, debit, credit FROM journal_line WHERE entry_id = r.id
             EXCEPT ALL SELECT gl_account_id, role, loan_id, credit, debit FROM journal_line WHERE entry_id = r.reverses_entry_id)
            UNION ALL
            (SELECT gl_account_id, role, loan_id, credit, debit FROM journal_line WHERE entry_id = r.reverses_entry_id
             EXCEPT ALL SELECT gl_account_id, role, loan_id, debit, credit FROM journal_line WHERE entry_id = r.id))`
      );
      return { tb: Number(tb!.total), unbalanced, unmirrored };
    });
    expect(ledger.tb, `${step}: trial balance`).to.equal(0);
    expect(ledger.unbalanced, `${step}: unbalanced entries`).to.deep.equal([]);
    expect(ledger.unmirrored, `${step}: reversals that do not mirror their original`).to.deep.equal([]);

    const ref = { space: 'LOAN' as const, id };
    const reconciliation = await readReconciliation(TENANT, ref);
    expect(reconciliation.matches, `${step}: statement ${reconciliation.ledger.toDb()} vs principal ${reconciliation.components.toDb()}`).to.equal(true);

    const components = await readAccountBalances(TENANT, ref, 'NGN');
    const c = (name: string) => kobo(Number(components.get(name)?.toDb() ?? 0));
    const l = await loan(id);
    const s = l.summary;
    expect([kobo(s.principalOutstanding), kobo(s.interestOutstanding), kobo(s.feeChargesOutstanding), kobo(s.penaltyChargesOutstanding)], `${step}: summary vs components`).to.deep.equal([
      c('PRINCIPAL'),
      c('INTEREST'),
      c('FEE'),
      c('PENALTY')
    ]);
    const net = await roles(id);
    expect(kobo(net.LOAN_PORTFOLIO), `${step}: LOAN_PORTFOLIO`).to.equal(c('PRINCIPAL'));
    expect(kobo(net.OVERPAYMENT), `${step}: OVERPAYMENT`).to.equal(-c('OVERPAYMENT'));
    // Under accrual-upfront what is owed was booked at disbursement; cash and (with no end-of-day run yet)
    // accrual-periodic book no receivable. (Interest paid on an accrual-periodic loan before it is accrued
    // breaks this: scenario E3, pending.)
    const booked = rule === 'ACCRUAL_UPFRONT';
    expect(kobo(net.INTEREST_RECEIVABLE), `${step}: INTEREST_RECEIVABLE`).to.equal(booked ? c('INTEREST') : 0);
    expect(kobo(net.FEES_RECEIVABLE), `${step}: FEES_RECEIVABLE`).to.equal(booked ? c('FEE') : 0);
    expect(kobo(net.PENALTIES_RECEIVABLE), `${step}: PENALTIES_RECEIVABLE`).to.equal(booked ? c('PENALTY') : 0);

    const periods = (l.repaymentSchedule.periods as Period[]).filter((p) => p.period !== undefined);
    expect(kobo(periods.reduce((sum, p) => sum + p.totalOutstandingForPeriod, 0)), `${step}: schedule vs summary`).to.equal(kobo(s.totalOutstanding));
  }

  // ------------------------------------------------------------------------------------- the scenarios

  /** A scenario: its loan, its accounting rule, and the evidence of each step. */
  class Scenario {
    id = 0;
    dues: string[] = [];
    readonly evidence: Evidence[] = [];
    private mark = 0;

    constructor(
      readonly name: string,
      readonly rule: Rule,
      readonly productId: number
    ) {}

    async today(): Promise<string> {
      return withTenantTx(TENANT, (tx) => readBusinessDate(tx));
    }

    /** Move the business date forward (BR-PLT-05: never back). */
    async advanceTo(date: string): Promise<void> {
      if (date <= (await this.today())) return;
      await moveBusinessDate(date).expect(200);
    }

    /** Run one step: the call, then the books, then the evidence. */
    async step(name: string, call: () => Promise<request.Response>, body?: unknown): Promise<request.Response> {
      const res = await call();
      expect(res.status, `${this.name} / ${name}: ${JSON.stringify(res.body)}`).to.equal(200);
      await this.record(name, body, res.body);
      return res;
    }

    async record(name: string, body?: unknown, response?: unknown): Promise<void> {
      await booksHold(this.id, this.rule, `${this.name} / ${name}`);
      const l = await loan(this.id);
      this.evidence.push({
        step: name,
        businessDate: await this.today(),
        ...(body !== undefined ? { request: body } : {}),
        ...(response !== undefined ? { response } : {}),
        entries: await entriesAfter(this.mark),
        loan: { status: l.status.id, principalOutstanding: l.summary.principalOutstanding, totalOutstanding: l.summary.totalOutstanding, totalOverdue: l.summary.totalOverdue ?? 0 }
      });
      this.mark = await lastEntryId();
    }

    /** veend-tenant's composite booking: create, approve and disburse in one transaction (FR-LN-07). */
    async book(): Promise<void> {
      this.mark = await lastEntryId();
      const on = await this.today();
      const application = {
        productId: this.productId, clientId, loanType: 'individual', principal: 100000, loanTermFrequency: 3, loanTermFrequencyType: 2, numberOfRepayments: 3,
        repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5, amortizationType: 1, interestType: 1, interestCalculationPeriodType: 1,
        expectedDisbursementDate: on, submittedOnDate: on, transactionProcessingStrategyId: 1,
        charges: [{ chargeId: 1, amount: 500 }, { chargeId: 2, amount: 2 }], externalId: `g3-${this.name}`, ...dated
      };
      const items = [
        { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application) },
        { requestId: 2, reference: 1, method: 'POST', relativeUrl: 'loans/$.loanId?command=approve', body: JSON.stringify({ approvedOnDate: on, ...dated }) },
        { requestId: 3, reference: 2, method: 'POST', relativeUrl: 'loans/$.loanId?command=disburse', body: JSON.stringify({ actualDisbursementDate: on, paymentTypeId: 1, ...dated }) }
      ];
      const res = await veend.post('/batches?enclosingTransaction=true', items as unknown as object).expect(200);
      const results = res.body as Array<{ statusCode: number; body: string }>;
      expect(results.map((r) => r.statusCode)).to.deep.equal([200, 200, 200]);
      this.id = (JSON.parse(results[0]!.body) as { loanId: number }).loanId;
      const l = await loan(this.id);
      this.dues = (l.repaymentSchedule.periods as Period[]).filter((p) => p.period !== undefined).map((p) => iso(p.dueDate));
      expect(l.status.id).to.equal(300);
      expect(kobo(l.summary.totalOutstanding)).to.equal(kobo(117000.01));
      expect((l.repaymentSchedule.periods as Period[]).filter((p) => p.period !== undefined).map((p) => kobo(p.totalOutstandingForPeriod))).to.deep.equal([3900000, 3900000, 3900001]);
      await this.record('book: create, approve, disburse in one batch', items, results);
    }

    transaction(verb: string, body: object, who: typeof veend | typeof ops = veend) {
      const payload = { ...dated, ...body };
      return this.step(`${verb} ${JSON.stringify(body)}`, () => who.post(`/loans/${this.id}/transactions?command=${verb}`, payload, keyFor(who.via)), payload);
    }

    async repay(amount: number, extra: object = {}, who: typeof veend | typeof ops = veend) {
      return this.transaction('repayment', { transactionDate: await this.today(), transactionAmount: amount, paymentTypeId: 1, ...extra }, who);
    }

    /** Undo a transaction; outside the reversal window it waits for a checker, who approves it. */
    async undo(transactionId: number, who: typeof veend | typeof ops = veend): Promise<request.Response> {
      const body = { transactionDate: await this.today(), transactionAmount: 0, ...dated };
      const res = await who.post(`/loans/${this.id}/transactions/${transactionId}?command=undo`, body).expect(200);
      if ('commandId' in res.body && !('resourceId' in res.body)) {
        return this.step(`undo ${transactionId}, approved by a checker`, () => checker.post(`/makercheckers/${res.body.commandId}?command=approve`), body);
      }
      await this.record(`undo ${transactionId}`, body, res.body);
      return res;
    }

    async outstanding(): Promise<number> {
      return (await loan(this.id)).summary.totalOutstanding as number;
    }

    async txn(transactionId: number) {
      return (await reader.get(`/loans/${this.id}/transactions/${transactionId}`).expect(200)).body;
    }

    save(): void {
      const dir = process.env.G3_EVIDENCE_DIR;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${this.name}.json`), `${JSON.stringify({ scenario: this.name, rule: this.rule, loanId: this.id, steps: this.evidence }, null, 2)}\n`);
    }
  }

  // ------------------------------------------------------------------------------------------ set-up

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: TENANT, name: 'G3 scenarios' });
    const today = await withTenantTx(TENANT, (tx) => readBusinessDate(tx));
    // Held commands run with the maker's stored roles.
    await withTenantTx(TENANT, async (tx) => {
      await tx.execute("INSERT INTO principal_role (principal_type, principal_id, role_id) SELECT 'SERVICE', 'veend', id FROM role WHERE name = 'SERVICE_LENDING'");
      const [role] = await tx.query<{ id: string }>("INSERT INTO role (name, description) VALUES ('RECOVERY_OPS', 'Write-offs and recoveries') RETURNING id");
      await tx.execute(
        "INSERT INTO role_permission (role_id, permission_code) SELECT $1, unnest(ARRAY['WRITEOFF_LOAN', 'UNDOWRITEOFF_LOAN', 'RECOVERYPAYMENT_LOAN', 'ADJUST_LOAN', 'READ_LOAN'])",
        [role!.id]
      );
      await tx.execute("INSERT INTO principal_role (principal_type, principal_id, role_id) VALUES ('SERVICE', 'ops', $1)", [role!.id]);
    });
    clientId = (
      await admin.post('/clients', { firstname: 'Bola', lastname: 'Adeyemi', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200)
    ).body.clientId;
    await admin.post('/charges', { name: 'Processing fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 500, chargeTimeType: 1, chargeCalculationType: 1, chargePaymentMode: 0, active: true, locale: 'en' }).expect(200);
    await admin
      .post('/charges', { name: 'Loan service fee', chargeAppliesTo: 1, currencyCode: 'NGN', amount: 2, chargeTimeType: 8, chargeCalculationType: 2, chargePaymentMode: 0, active: true, minCap: 500, maxCap: 5000, locale: 'en' })
      .expect(200);
    // Products 1, 2 and 3: the same terms under accrual-upfront (veend-tenant's), cash and accrual-periodic.
    for (const [name, shortName, accountingRule] of [['Salary advance', 'Sal', 4], ['Cash advance', 'Csh', 2], ['Periodic advance', 'Prd', 3]] as const) {
      await admin
        .post('/loanproducts', {
          name, shortName, currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 100000, minPrincipal: 10000, maxPrincipal: 500000,
          numberOfRepayments: 3, minNumberOfRepayments: 1, maxNumberOfRepayments: 6, repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5,
          minInterestRatePerPeriod: 2.5, maxInterestRatePerPeriod: 10, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
          transactionProcessingStrategyId: 1, accountingRule, charges: [{ id: 1 }, { id: 2 }],
          fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24,
          overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33,
          ...(accountingRule === 2 ? {} : { receivableInterestAccountId: 6, receivableFeeAccountId: 10, receivablePenaltyAccountId: 7 }),
          locale: 'en'
        })
        .expect(200);
    }
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('A. book → partial → late → reversal (through a checker) → payoff', async function () {
    const s = new Scenario('A-book-partial-late-reversal-payoff', 'ACCRUAL_UPFRONT', 1);
    await s.book();
    const [d1, d2, d3] = s.dues as [string, string, string];

    // On the first due date, 20,000 of 39,000: fee 666.67, interest 5,000, principal 14,333.33.
    await s.advanceTo(d1);
    const partial = (await s.repay(20000)).body.resourceId as number;
    expect(await s.txn(partial)).to.include({ principalPortion: 14333.33, interestPortion: 5000, feeChargesPortion: 666.67 });
    expect(kobo(await s.outstanding())).to.equal(kobo(97000.01));

    // Ten days after the second due date, both instalments are late: 19,000 + 39,000.
    await s.advanceTo(addDays(d2, 10));
    const late = await loan(s.id);
    expect(late.summary.totalOverdue).to.equal(58000);
    expect(iso(late.summary.overdueSinceDate)).to.equal(d1);
    // 50,000 late: instalment 1's principal 19,000, then instalment 2's fee, interest and 25,333.33 principal.
    const latePayment = (await s.repay(50000)).body.resourceId as number;
    expect(await s.txn(latePayment)).to.include({ principalPortion: 44333.33, interestPortion: 5000, feeChargesPortion: 666.67 });
    expect(kobo(await s.outstanding())).to.equal(kobo(47000.01));
    expect((await loan(s.id)).summary.totalOverdue).to.equal(8000);

    // The partial payment bounced. Dated more than 30 days back, its undo waits for a checker. The late
    // payment is re-allocated in place: instalment 1 in full, then instalment 2's fee, interest and 5,333.33.
    await s.undo(partial);
    expect((await s.txn(partial)).manuallyReversed).to.equal(true);
    expect(await s.txn(latePayment)).to.include({ principalPortion: 38666.66, interestPortion: 10000, feeChargesPortion: 1333.34 });
    expect(kobo(await s.outstanding())).to.equal(kobo(67000.01));

    // Payoff on the last due date closes the loan with obligations met.
    await s.advanceTo(d3);
    await s.repay(67000.01);
    const closed = await loan(s.id);
    expect(closed.status).to.include({ id: 600, closedObligationsMet: true });
    expect(iso(closed.timeline.closedOnDate)).to.equal(d3);
    expect(await roles(s.id)).to.include({ LOAN_PORTFOLIO: 0, INTEREST_RECEIVABLE: 0, FEES_RECEIVABLE: 0 });
    s.save();
  });

  it('B. duplicate upload, overpayment, refund and its undo', async function () {
    const s = new Scenario('B-duplicates-overpayment-refund', 'ACCRUAL_UPFRONT', 1);
    await s.book();
    const [d1, d2] = s.dues as [string, string, string];

    // The same repayment uploaded twice the same day is booked once (U-3).
    await s.advanceTo(d1);
    const first = (await s.repay(39000)).body.resourceId as number;
    const again = await s.repay(39000);
    expect(again.body.resourceId).to.equal(first);
    expect((await loan(s.id)).transactions.filter((t: { type: { repayment: boolean }; manuallyReversed: boolean }) => t.type.repayment && !t.manuallyReversed)).to.have.length(1);

    // A callback retried with its reference: the original, not a second payment.
    await s.advanceTo(d2);
    const referenced = (await s.repay(39000, { externalId: 'remita-callback-1' })).body.resourceId as number;
    const retried = await s.repay(39000, { externalId: 'remita-callback-1', note: 'retry' });
    expect(retried.body).to.include({ resourceId: referenced });
    expect(retried.body.changes).to.include({ duplicate: true });
    expect(kobo(await s.outstanding())).to.equal(kobo(39000.01));

    // 40,000 against 39,000.01 overpays by 999.99 (700); refunding it closes the loan (600).
    await s.repay(40000);
    expect((await loan(s.id)).status.id).to.equal(700);
    expect(kobo((await roles(s.id)).OVERPAYMENT)).to.equal(-99999);
    const refund = (await s.transaction('creditBalanceRefund', { transactionDate: await s.today(), transactionAmount: 999.99 })).body.resourceId as number;
    expect((await loan(s.id)).status.id).to.equal(600);
    await s.undo(refund);
    expect((await loan(s.id)).status.id).to.equal(700);
    // The same refund body again the same day would be taken for a retry of the first; this one says why.
    await s.transaction('creditBalanceRefund', { transactionDate: await s.today(), transactionAmount: 999.99, note: 'refunded again after the undo' });
    expect((await loan(s.id)).status.id).to.equal(600);
    expect((await roles(s.id)).OVERPAYMENT).to.equal(0);
    s.save();
  });

  it('C. write-off, routed collections and recoveries, their undoing, and payoff', async function () {
    const s = new Scenario('C-writeoff-recovery', 'ACCRUAL_UPFRONT', 1);
    await s.book();
    const [d1, d2] = s.dues as [string, string, string];
    await s.advanceTo(d1);
    await s.repay(39000);

    // Forty days past the second due date the rest is written off: 78,000.01, all of it booked under
    // accrual-upfront, so all of it is the loss (decided 2026-12-11, option (a)).
    await s.advanceTo(addDays(d2, 40));
    const writeOff = await s.transaction('writeoff', { transactionDate: await s.today(), writeoffReasonId: 2 }, ops);
    expect(writeOff.body.changes).to.include({ writtenOffAmount: 78000.01, lossPosted: 78000.01, notBooked: 0 });
    expect(kobo((await roles(s.id)).LOSSES_WRITTEN_OFF)).to.equal(kobo(78000.01));

    // veend-tenant's collections keep coming: booked as recoveries (BR-WO-02). Operations book an insurance claim.
    const routed = await s.repay(10000);
    expect(routed.body.changes).to.include({ routedToRecovery: true });
    const insurance = await owner(async (tx) => Number((await tx.query<{ id: string }>("SELECT id FROM payment_type WHERE code = 'INSURANCE'"))[0]!.id));
    const claim = await s.transaction('recoverypayment', { transactionDate: await s.today(), transactionAmount: 5000, paymentTypeId: insurance }, ops);
    expect(claim.body.changes).to.include({ totalRecovered: 15000 });
    expect((await roles(s.id)).INCOME_FROM_RECOVERY).to.equal(-15000);
    expect((await loan(s.id)).summary).to.include({ totalRecovered: 15000, writeoffReasonId: 2 });

    // The borrower comes back: recoveries undone, then the write-off, through a checker (BR-WO-03).
    await s.undo(routed.body.resourceId as number, ops);
    await s.undo(claim.body.resourceId as number, ops);
    const held = await ops.post(`/loans/${s.id}/transactions?command=undowriteoff`, {}).expect(200);
    expect(held.body).to.have.keys(['commandId']);
    await s.step('undo write-off, approved by a checker', () => checker.post(`/makercheckers/${held.body.commandId}?command=approve`));
    expect((await loan(s.id)).status.id).to.equal(300);
    expect((await roles(s.id)).LOSSES_WRITTEN_OFF).to.equal(0);

    await s.repay(78000.01);
    expect((await loan(s.id)).status.id).to.equal(600);
    s.save();
  });

  it('D. a backdated repayment re-allocates a later one; interest waiver; adjustment; payoff', async function () {
    const s = new Scenario('D-backdated-waiver-adjustment', 'ACCRUAL_UPFRONT', 1);
    await s.book();
    const [d1] = s.dues as [string, string, string];
    await s.advanceTo(addDays(d1, 5));
    const later = (await s.repay(39000)).body.resourceId as number;

    // 10,000 found dated two days earlier: it takes instalment 1's fee, interest and 4,333.33; the later
    // 39,000 now pays instalment 1's remaining 29,000, then instalment 2's fee, interest and 4,333.33.
    const earlier = (await s.repay(10000, { transactionDate: addDays(d1, 3) })).body.resourceId as number;
    expect(await s.txn(earlier)).to.include({ principalPortion: 4333.33, interestPortion: 5000, feeChargesPortion: 666.67 });
    expect(await s.txn(later)).to.include({ principalPortion: 33333.33, interestPortion: 5000, feeChargesPortion: 666.67 });
    expect(kobo(await s.outstanding())).to.equal(kobo(68000.01));

    // Waive 5,000 of interest: instalment 3's, the oldest still owed.
    await s.transaction('waiveinterest', { transactionDate: await s.today(), transactionAmount: 5000 });
    expect(kobo(await s.outstanding())).to.equal(kobo(63000.01));

    // The 10,000 was really 12,000: adjusted in place of the original.
    const adjusted = await s.step(
      'adjust the backdated repayment to 12,000',
      async () => veend.post(`/loans/${s.id}/transactions/${earlier}`, { transactionDate: addDays(d1, 3), transactionAmount: 12000, ...dated }),
      { transactionAmount: 12000 }
    );
    expect(adjusted.body.changes).to.include({ reversedTransactionId: earlier });
    expect(kobo(await s.outstanding())).to.equal(kobo(61000.01));

    await s.repay(61000.01);
    expect((await loan(s.id)).status.id).to.equal(600);
    s.save();
  });

  it('E. the same loan under cash and accrual-periodic accounting', async function () {
    // Cash: income when paid; no receivable at any point.
    const cash = new Scenario('E1-cash', 'CASH', 2);
    await cash.book();
    await cash.advanceTo(cash.dues[0]!);
    const paid = (await cash.repay(39000)).body.resourceId as number;
    expect(await cash.txn(paid)).to.include({ principalPortion: 33333.33, interestPortion: 5000, feeChargesPortion: 666.67 });
    expect(await roles(cash.id)).to.not.have.any.keys('INTEREST_RECEIVABLE', 'FEES_RECEIVABLE');
    await cash.repay(78000.01);
    expect((await loan(cash.id)).status.id).to.equal(600);
    cash.save();

    // Accrual-periodic with no end-of-day accrual yet: a write-off posts the principal alone as the loss,
    // and the interest and fees never booked are dropped (decided 2026-12-11, option (a)).
    const periodic = new Scenario('E2-accrual-periodic', 'ACCRUAL_PERIODIC', 3);
    await periodic.book();
    await periodic.advanceTo(periodic.dues[0]!);
    const writeOff = await periodic.transaction('writeoff', { transactionDate: await periodic.today() }, ops);
    expect(writeOff.body.changes).to.include({ lossPosted: 100000 });
    expect(kobo(writeOff.body.changes.notBooked)).to.equal(kobo(17000.01));
    expect(firstCode(await veend.post(`/loans/${periodic.id}/transactions?command=writeoff`, { transactionDate: await periodic.today(), ...dated }).expect(403))).to.equal(
      'error.msg.loan.writeoff.not.allowed'
    );
    periodic.save();
  });

  // Pending a decision: on an accrual-periodic loan, a repayment credits INTEREST_RECEIVABLE with interest
  // that no accrual has debited yet (the end-of-day accrual arrives with COB, P4), so the receivable goes
  // below zero and, if the loan then closes or is written off, stays there with the income never booked.
  // How Fineract's accrual jobs treat such a loan is to be confirmed against the golden fixtures (D12); its
  // income posting at closure covers only loans that compound recalculated interest.
  it('E3. accrual-periodic: interest paid before it is accrued keeps the receivable at zero');
});
