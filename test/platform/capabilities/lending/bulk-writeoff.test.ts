/**
 * Bulk write-off (P4, 05-modules/writeoff-provisioning.md FR-WO-08; roadmap "500 loans idempotent"):
 * `POST /batches` with up to 500 `loans/{id}/transactions?command=writeoff` requests, as the portfolio
 * clean-up during migration sends them.
 *
 * - 500 loans written off in one batch (BULK_WRITEOFF_LOANS overrides the count), with per-item results:
 *   a loan that is not active answers its own 403 and the others are written off.
 * - The batch resent with the same externalIds answers every loan as it was first written off: the same
 *   transaction ids, no second write-off, no new journal entries (BR-TXN-01).
 * - Per-item `Idempotency-Key` headers replay the same way.
 * - `enclosingTransaction=true`: one refused item leaves every loan in the batch active.
 * - More than 500 requests is a 400.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { BATCH_ROUTES } from '../../../../src/api/fineract/batches.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { readBusinessDates } from '../../../../src/platform/business-date/index.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { withCapability, withTenantTx, type TxHandle } from '../../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';
const TENANT = 'bulkwo';
const LOANS = Number(process.env.BULK_WRITEOFF_LOANS ?? 500);
const PRINCIPAL = 90000;
const LOSSES = 24; // the default chart's "Losses written off" expense account
const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

interface BatchItem {
  requestId: number;
  reference?: number;
  method: 'POST' | 'GET' | 'PUT' | 'DELETE';
  relativeUrl: string;
  body?: string;
  headers?: Array<{ name: string; value: string }>;
}
interface BatchResult {
  requestId: number;
  statusCode: number;
  body: string;
}
type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string }> };
const codeOf = (body: string) => {
  const parsed = JSON.parse(body) as ErrorBody;
  return parsed.errors?.[0]?.userMessageGlobalisationCode ?? parsed.userMessageGlobalisationCode;
};

describe('capabilities/lending bulk write-off (P4, FR-WO-08)', function () {
  this.timeout(1_800_000);

  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    req.principal = principal({ tenantKey: TENANT, actorType: 'SERVICE', actorId: 'migration', permissions: ['ALL_FUNCTIONS', 'CHECKER_SUPER_USER'], via: 'BASIC' });
    next();
  }

  const app = express()
    .use(express.json({ limit: '10mb' }))
    .use(
      '/fineract-provider',
      createFineractRouter({
        authenticator: testAuthenticator,
        resources: [
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/loanproducts', routes: LOAN_PRODUCT_ROUTES },
          { path: '/loans', routes: LOAN_ROUTES },
          { path: '/batches', routes: BATCH_ROUTES }
        ]
      })
    );
  const post = (path: string, body: object) => request(app).post(`${API}${path}`).send(body);
  const batch = async (items: readonly BatchItem[], enclosing = false) =>
    (await post(`/batches${enclosing ? '?enclosingTransaction=true' : ''}`, items as unknown as object).expect(200)).body as BatchResult[];
  const owner = <T>(fn: (tx: TxHandle) => Promise<T>, capability: 'kernel' | 'lending' = 'kernel') => withTenantTx(TENANT, () => withCapability(capability, fn));
  /** Write-offs booked, journal entries, losses posted and the trial balance. */
  const books = async () => {
    const writeOffs = await owner(async (tx) => {
      const [row] = await tx.query<{ n: string }>('SELECT count(*)::text AS n FROM loan_transaction WHERE type = 6 AND NOT reversed');
      return Number(row!.n);
    }, 'lending');
    return owner(async (tx) => {
      const [row] = await tx.query<{ entries: string; losses: string | null; net: string | null }>(
        `SELECT (SELECT count(*) FROM journal_entry)::text AS entries,
                (SELECT sum(debit - credit) FROM journal_line WHERE gl_account_id = ${LOSSES})::text AS losses,
                (SELECT sum(debit - credit) FROM journal_line)::text AS net`
      );
      return { writeOffs, entries: Number(row!.entries), losses: Number(row!.losses ?? 0), net: Number(row!.net ?? 0) };
    });
  };
  const status = async (id: number) => (await request(app).get(`${API}/loans/${id}`).expect(200)).body.status.id as number;

  let today: string;
  let clientId: number;
  let active: number[] = [];
  let approvedOnly: number;

  /** Books `count` loans through /batches, create-approve-disburse chained by references, 166 loans a batch. */
  const bookLoans = async (count: number, disburse = true) => {
    const application = {
      productId: 1, clientId, loanType: 'individual', principal: PRINCIPAL, loanTermFrequency: 3, loanTermFrequencyType: 2, numberOfRepayments: 3, repaymentEvery: 1,
      repaymentFrequencyType: 2, interestRatePerPeriod: 5, amortizationType: 1, interestType: 1, interestCalculationPeriodType: 1, expectedDisbursementDate: today,
      submittedOnDate: today, transactionProcessingStrategyCode: 'mifos-standard-strategy', ...dated
    };
    const steps = disburse ? 3 : 2;
    const ids: number[] = [];
    for (let done = 0; done < count; ) {
      const n = Math.min(count - done, Math.floor(500 / steps));
      const items: BatchItem[] = [];
      for (let i = 0; i < n; i++) {
        const at = i * steps + 1;
        items.push({ requestId: at, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application) });
        items.push({ requestId: at + 1, reference: at, method: 'POST', relativeUrl: 'loans/$.loanId?command=approve', body: JSON.stringify({ approvedOnDate: today, ...dated }) });
        if (disburse) {
          items.push({
            requestId: at + 2, reference: at + 1, method: 'POST', relativeUrl: 'loans/$.loanId?command=disburse', body: JSON.stringify({ actualDisbursementDate: today, paymentTypeId: 1, ...dated })
          });
        }
      }
      const results = await batch(items);
      const failed = results.filter((r) => r.statusCode !== 200);
      expect(failed, JSON.stringify(failed.slice(0, 3))).to.have.length(0);
      for (let i = 0; i < n; i++) ids.push((JSON.parse(results[i * steps]!.body) as { loanId: number }).loanId);
      done += n;
    }
    return ids;
  };
  const writeOff = (id: number, requestId: number, extra: Partial<BatchItem> = {}, body: object = { externalId: `WO-${id}` }): BatchItem => ({
    requestId,
    method: 'POST',
    relativeUrl: `loans/${id}/transactions?command=writeoff`,
    body: JSON.stringify({ transactionDate: today, note: 'Migration clean-up', ...body, ...dated }),
    ...extra
  });

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: TENANT, name: 'Bulk write-off' });
    today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
    clientId = (await post('/clients', { firstname: 'Bola', lastname: 'Ade', officeId: 1, legalFormId: 1, active: true, activationDate: addDays(today, -30), ...dated }).expect(200))
      .body.clientId as number;
    // Cash accounting, so each write-off posts its principal to losses and the ledger can be counted.
    await post('/loanproducts', {
      name: 'Clean-up advance', shortName: 'CLN', currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: PRINCIPAL, numberOfRepayments: 3,
      repaymentEvery: 1, repaymentFrequencyType: 2, interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1,
      interestCalculationPeriodType: 1, transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule: 2, locale: 'en',
      fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: LOSSES,
      overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33
    }).expect(200);
    const started = Date.now();
    active = await bookLoans(LOANS - 1);
    [approvedOnly] = await bookLoans(1, false);
    console.log(`      booked ${LOANS} loans in ${Math.round((Date.now() - started) / 1000)} s`);
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  let first: BatchResult[];

  it(`writes off ${LOANS} loans in one batch, with a per-item refusal for the loan that is not active`, async function () {
    const start = await books();
    const items = [...active, approvedOnly!].map((id, i) => writeOff(id, i + 1));
    expect(items).to.have.length(LOANS);
    const started = Date.now();
    first = await batch(items);
    console.log(`      wrote off ${LOANS - 1} loans in ${Math.round((Date.now() - started) / 1000)} s`);

    expect(first.map((r) => r.requestId)).to.deep.equal(items.map((i) => i.requestId));
    const refused = first.filter((r) => r.statusCode !== 200);
    expect(refused.map((r) => [r.requestId, r.statusCode, codeOf(r.body)])).to.deep.equal([[LOANS, 403, 'error.msg.loan.writeoff.not.allowed']]);
    const after = await books();
    expect(after.writeOffs - start.writeOffs).to.equal(LOANS - 1);
    expect(after.losses - start.losses).to.equal((LOANS - 1) * PRINCIPAL);
    expect(after.net).to.equal(0);
    expect(await status(active[0]!)).to.equal(601);
    expect(await status(active.at(-1)!)).to.equal(601);
    expect(await status(approvedOnly!)).to.equal(200);
  });

  it('answers the resent batch as it was first written off, and writes nothing twice (BR-TXN-01)', async function () {
    const start = await books();
    const items = [...active, approvedOnly!].map((id, i) => writeOff(id, i + 1));
    const again = await batch(items);
    const ok = again.filter((r) => r.statusCode === 200).map((r) => JSON.parse(r.body) as { resourceId: number; changes: { duplicate?: boolean } });
    expect(ok).to.have.length(LOANS - 1);
    expect(ok.every((b) => b.changes.duplicate === true)).to.equal(true);
    // The same transaction ids as the first answers.
    const firstIds = first.filter((r) => r.statusCode === 200).map((r) => (JSON.parse(r.body) as { resourceId: number }).resourceId);
    expect(ok.map((b) => b.resourceId)).to.deep.equal(firstIds);
    expect(again.at(-1)!.statusCode).to.equal(403);
    expect(await books()).to.deep.equal(start);
  });

  it('refuses an externalId already used by another loan’s write-off', async function () {
    const [loan] = await bookLoans(1);
    const [result] = await batch([writeOff(loan!, 1, {}, { externalId: `WO-${active[0]}` })]);
    expect([result!.statusCode, codeOf(result!.body)]).to.deep.equal([403, 'error.msg.loan.transaction.duplicate.externalId']);
    expect(await status(loan!)).to.equal(300);
  });

  it('replays items by their Idempotency-Key header', async function () {
    const loans = await bookLoans(3);
    const items = loans.map((id, i) => writeOff(id, i + 1, { headers: [{ name: 'Idempotency-Key', value: `clean-up-${id}` }] }, {}));
    const once = await batch(items);
    expect(once.map((r) => r.statusCode)).to.deep.equal([200, 200, 200]);
    const start = await books();
    const twice = await batch(items);
    expect(twice.map((r) => r.statusCode)).to.deep.equal([200, 200, 200]);
    expect(twice.map((r) => (JSON.parse(r.body) as { resourceId: number }).resourceId)).to.deep.equal(once.map((r) => (JSON.parse(r.body) as { resourceId: number }).resourceId));
    expect(await books()).to.deep.equal(start);
  });

  it('writes off nothing in an enclosing batch with one refused item', async function () {
    const loans = await bookLoans(2);
    const start = await books();
    const results = await batch([writeOff(loans[0]!, 1), writeOff(approvedOnly!, 2), writeOff(loans[1]!, 3)], true);
    expect(results.map((r) => [r.requestId, r.statusCode])).to.deep.equal([[2, 403]]);
    expect(await books()).to.deep.equal(start);
    expect([await status(loans[0]!), await status(loans[1]!)]).to.deep.equal([300, 300]);
  });

  it('refuses a batch of more than 500 requests', async function () {
    const items = Array.from({ length: 501 }, (_, i) => writeOff(active[0]!, i + 1));
    const res = await post('/batches', items as unknown as object).expect(400);
    expect((res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode).to.equal('validation.msg.batch.requests.too.many');
  });
});
