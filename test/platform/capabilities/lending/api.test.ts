/**
 * Charges, loan products, the loan template and the schedule calculation over HTTP (05-modules/charges.md,
 * loan-products.md, loan-schedule-engine.md; P2): the compat calls P1–P6, L1 and L2 in Fineract's shapes,
 * through the command bus and the lending role.
 */

import { expect } from 'chai';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { CHARGE_ROUTES } from '../../../../src/api/fineract/charges.js';
import { CLIENT_ROUTES } from '../../../../src/api/fineract/clients.js';
import { LOAN_PRODUCT_ROUTES } from '../../../../src/api/fineract/loanproducts.js';
import { LOAN_ROUTES } from '../../../../src/api/fineract/loans.js';
import { GL_ACCOUNT_ROUTES } from '../../../../src/api/fineract/glaccounts.js';
import { createFineractRouter } from '../../../../src/api/fineract/router.js';
import { closePools, getPool } from '../../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../../src/platform/db/sequelize.js';
import { provisionTenant } from '../../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../../src/platform/tenancy/registry.js';
import { dropAppSchemas, ensureTestDatabase } from '../../helpers/db.js';
import { principal } from '../../commands/fixtures.js';

const API = '/fineract-provider/api/v1';

type ErrorBody = { userMessageGlobalisationCode: string; errors?: Array<{ userMessageGlobalisationCode: string; parameterName?: string }> };

describe('capabilities/lending over HTTP (P2)', function () {
  function testAuthenticator(req: Request, _res: Response, next: NextFunction): void {
    const permissions = req.get('X-Test-Permissions');
    if (permissions !== undefined) {
      req.principal = principal({ actorId: 'veend', permissions: permissions.split(',').filter(Boolean), via: req.get('X-Test-Via') === 'BASIC' ? 'BASIC' : 'BEARER' });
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
          { path: '/loans', routes: LOAN_ROUTES },
          { path: '/clients', routes: CLIENT_ROUTES },
          { path: '/glaccounts', routes: GL_ACCOUNT_ROUTES }
        ]
      })
    );

  const as = (permissions: string, via: 'BASIC' | 'BEARER' = 'BEARER') => ({
    get: (path: string) => request(app).get(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via),
    post: (path: string, body: object = {}) => request(app).post(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).send(body),
    put: (path: string, body: object) => request(app).put(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via).send(body),
    delete: (path: string) => request(app).delete(`${API}${path}`).set('X-Test-Permissions', permissions).set('X-Test-Via', via)
  });
  const admin = as('ALL_FUNCTIONS');
  const veend = as('ALL_FUNCTIONS', 'BASIC');
  const reader = as('READ_CHARGE,READ_LOANPRODUCT,READ_LOAN');
  const code = (res: request.Response) => (res.body as ErrorBody).userMessageGlobalisationCode;
  const firstCode = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.userMessageGlobalisationCode;
  const firstParam = (res: request.Response) => (res.body as ErrorBody).errors?.[0]?.parameterName;

  /** veend-tenant's charge (compat P4). */
  const serviceFee = (overrides: object = {}) => ({
    name: 'Loan service fee',
    chargeAppliesTo: 1,
    currencyCode: 'NGN',
    amount: 2,
    chargeTimeType: 8,
    chargeCalculationType: 2,
    chargePaymentMode: 0,
    penalty: false,
    active: true,
    minCap: 500,
    maxCap: 5000,
    locale: 'en',
    ...overrides
  });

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

  /** veend-tenant's product (compat P2), with the template's first strategy. */
  const salaryProduct = (overrides: object = {}) => ({
    name: 'Salary advance',
    shortName: 'Sal',
    currencyCode: 'NGN',
    digitsAfterDecimal: '2',
    inMultiplesOf: 0,
    principal: 100000,
    minPrincipal: 10000,
    maxPrincipal: 500000,
    numberOfRepayments: 3,
    minNumberOfRepayments: 1,
    maxNumberOfRepayments: 6,
    repaymentEvery: 1,
    repaymentFrequencyType: 2,
    interestRatePerPeriod: 5,
    minInterestRatePerPeriod: 2.5,
    maxInterestRatePerPeriod: 10,
    interestRateFrequencyType: 2,
    interestType: 1,
    amortizationType: 1,
    interestCalculationPeriodType: 1,
    transactionProcessingStrategyId: 1,
    accountingRule: 4,
    charges: [{ id: 1 }],
    ...GL,
    locale: 'en',
    ...overrides
  });

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  describe('/charges (P4–P6)', function () {
    it('serves the template with loan charge options', async function () {
      const t = (await reader.get('/charges/template').expect(200)).body;
      expect(t.currencyOptions.map((c: { code: string }) => c.code)).to.include('NGN');
      expect(t.chargeTimeTypeOptions.map((o: { id: number }) => o.id)).to.deep.equal([1, 2, 8, 9]);
      expect(t.chargeCalculationTypeOptions.map((o: { id: number }) => o.id)).to.deep.equal([1, 2, 3, 4, 5]);
      expect(t.chargePaymetModeOptions).to.deep.equal([{ id: 0, code: 'chargepaymentmode.regular', value: 'Regular' }]);
    });

    it('creates veend-tenant\'s service fee and reads it back in Fineract\'s shape', async function () {
      expect((await veend.post('/charges', serviceFee()).expect(200)).body).to.deep.equal({ resourceId: 1 });
      const c = (await reader.get('/charges/1').expect(200)).body;
      expect(c).to.include({ id: 1, name: 'Loan service fee', active: true, penalty: false, amount: 2, minCap: 500, maxCap: 5000 });
      expect(c.currency).to.include({ code: 'NGN', decimalPlaces: 2 });
      expect(c.chargeTimeType).to.deep.include({ id: 8 });
      expect(c.chargeCalculationType).to.deep.include({ id: 2 });
      expect(c.chargeAppliesTo).to.deep.include({ id: 1 });
      expect(c.chargePaymentMode).to.deep.include({ id: 0 });
      expect((await reader.get('/charges').expect(200)).body).to.have.length(1);
    });

    it('takes feeInterval and feeFrequency together on any time type', async function () {
      const res = await admin.post('/charges', serviceFee({ name: 'Monthly fee', feeInterval: 1, feeFrequency: 2 })).expect(200);
      const c = (await reader.get(`/charges/${res.body.resourceId}`).expect(200)).body;
      expect(c.feeInterval).to.equal(1);
      expect(c.feeFrequency).to.deep.include({ id: 2 });
      const half = await admin.post('/charges', serviceFee({ name: 'Half', feeInterval: 1 })).expect(400);
      expect(firstCode(half)).to.equal('validation.msg.charge.feeFrequency.cannot.be.blank');
    });

    it('refuses invalid definitions with Fineract\'s codes', async function () {
      const calc = await admin.post('/charges', serviceFee({ name: 'X', chargeCalculationType: 5 })).expect(400);
      expect(firstCode(calc)).to.equal('validation.msg.charge.chargeCalculationType.is.not.one.of.expected.enumerations');
      const caps = await admin.post('/charges', serviceFee({ name: 'X', chargeCalculationType: 1 })).expect(400);
      expect(firstParam(caps)).to.equal('minCap');
      const overdue = await admin.post('/charges', serviceFee({ name: 'X', chargeTimeType: 9, minCap: null, maxCap: null })).expect(403);
      expect(firstCode(overdue)).to.equal('error.msg.charge.overdue.must.be.penalty');
      const currency = await admin.post('/charges', serviceFee({ name: 'X', currencyCode: 'USD' })).expect(404);
      expect(firstCode(currency)).to.equal('error.msg.currency.currencyCode.invalid');
      const duplicate = await admin.post('/charges', serviceFee()).expect(403);
      expect(code(duplicate)).to.equal('error.msg.charge.duplicate.name');
    });

    it('updates the amount and reports the change as a number (P5)', async function () {
      const res = await veend.put('/charges/1', { amount: 2.5, locale: 'en' }).expect(200);
      expect(res.body).to.deep.equal({ resourceId: 1, changes: { amount: 2.5 } });
      expect((await reader.get('/charges/1').expect(200)).body.amount).to.equal(2.5);
    });

    it('deletes an unused charge softly (P6), and answers 404 for it afterwards', async function () {
      const { resourceId } = (await admin.post('/charges', serviceFee({ name: 'Temporary' })).expect(200)).body;
      expect((await admin.delete(`/charges/${resourceId}`).expect(200)).body).to.deep.equal({ resourceId });
      await reader.get(`/charges/${resourceId}`).expect(404);
      // The name is free again.
      await admin.post('/charges', serviceFee({ name: 'Temporary' })).expect(200);
    });

    it('needs READ_CHARGE to read and CREATE_CHARGE to write', async function () {
      await as('READ_LOANPRODUCT').get('/charges').expect(403);
      await as('READ_CHARGE').post('/charges', serviceFee({ name: 'Y' })).expect(403);
    });
  });

  describe('/loanproducts (P1–P3)', function () {
    it('serves the template with the standard strategy first (veend-tenant takes [0])', async function () {
      const t = (await reader.get('/loanproducts/template').expect(200)).body;
      expect(t.transactionProcessingStrategyOptions[0]).to.include({ id: 1, code: 'mifos-standard-strategy' });
      expect(t.currency).to.include({ code: 'NGN' });
      expect(t.accountingRuleOptions.map((o: { id: number }) => o.id)).to.deep.equal([1, 2, 3, 4]);
      expect(t.chargeOptions.map((c: { id: number }) => c.id)).to.include(1);
    });

    it('creates veend-tenant\'s product, suffixing a short name already taken (BR-LP-02)', async function () {
      expect((await veend.post('/loanproducts', salaryProduct()).expect(200)).body).to.deep.equal({ resourceId: 1 });
      const second = await veend.post('/loanproducts', salaryProduct({ name: 'Salary advance plus' })).expect(200);
      expect(second.body).to.deep.equal({ resourceId: 2, changes: { shortName: 'Sal1' } });
      // Other callers get Fineract's refusal.
      const taken = await admin.post('/loanproducts', salaryProduct({ name: 'Another', shortName: 'SAL' })).expect(403);
      expect(code(taken)).to.equal('error.msg.product.loan.duplicate.short.name');
      const name = await admin.post('/loanproducts', salaryProduct({ shortName: 'NEW' })).expect(403);
      expect(code(name)).to.equal('error.msg.product.loan.duplicate.name');
    });

    it('reads the product in Fineract\'s shape, with the fields veend-tenant syncs (P1)', async function () {
      const p = (await reader.get('/loanproducts/1').expect(200)).body;
      expect(p).to.include({
        id: 1,
        name: 'Salary advance',
        shortName: 'Sal',
        status: 'loanProduct.active',
        principal: 100000,
        minPrincipal: 10000,
        maxPrincipal: 500000,
        numberOfRepayments: 3,
        minNumberOfRepayments: 1,
        maxNumberOfRepayments: 6,
        interestRatePerPeriod: 5,
        minInterestRatePerPeriod: 2.5,
        maxInterestRatePerPeriod: 10,
        annualInterestRate: 60,
        repaymentEvery: 1,
        transactionProcessingStrategyCode: 'mifos-standard-strategy',
        version: 1
      });
      expect(p.currency).to.include({ code: 'NGN', decimalPlaces: 2, inMultiplesOf: 0 });
      expect(p.interestType).to.deep.include({ id: 1 });
      expect(p.accountingRule).to.deep.include({ id: 4 });
      expect(p.accountingMappings).to.deep.include({ fundSourceAccount: { id: 5 }, receivablePenaltyAccount: { id: 7 } });
      expect(p.charges).to.have.length(1);
      expect(p.charges[0]).to.include({ id: 1, penalty: false, amount: 2.5, minCap: 500, maxCap: 5000 });
      expect(p.charges[0].chargeCalculationType.value).to.be.a('string');
      expect(p).to.not.have.property('currencyOptions');
      const list = (await reader.get('/loanproducts').expect(200)).body;
      expect(list.map((x: { id: number }) => x.id)).to.deep.equal([1, 2]);
    });

    it('refuses ranges out of order, missing GL roles and digits beyond the currency (BR-LP-01, 03, 06)', async function () {
      const order = await admin.post('/loanproducts', salaryProduct({ name: 'R1', shortName: 'R1', minPrincipal: 600000 })).expect(400);
      expect(firstCode(order)).to.equal('validation.msg.loanproduct.minPrincipal.is.greater.than.max');
      const outside = await admin.post('/loanproducts', salaryProduct({ name: 'R2', shortName: 'R2', principal: 5000 })).expect(400);
      expect(firstCode(outside)).to.equal('validation.msg.loanproduct.principal.is.not.within.min.max.range');
      const gl = await admin.post('/loanproducts', salaryProduct({ name: 'R3', shortName: 'R3', receivableInterestAccountId: undefined })).expect(400);
      expect(firstCode(gl)).to.equal('validation.msg.loanproduct.receivableInterestAccountId.cannot.be.blank');
      // Cash accounting does not need the receivables.
      await admin.post('/loanproducts', salaryProduct({ name: 'R4', shortName: 'R4', accountingRule: 2, receivableInterestAccountId: undefined })).expect(200);
      const digits = await admin.post('/loanproducts', salaryProduct({ name: 'R5', shortName: 'R5', digitsAfterDecimal: 3 })).expect(403);
      expect(firstCode(digits)).to.equal('error.msg.loanproduct.digitsAfterDecimal.exceeds.currency');
      const strategy = await admin.post('/loanproducts', salaryProduct({ name: 'R6', shortName: 'R6', transactionProcessingStrategyId: 99 })).expect(400);
      expect(firstParam(strategy)).to.equal('transactionProcessingStrategyId');
    });

    it('maps only enabled detail accounts of the type each role needs (BR-LP-03)', async function () {
      const missing = await admin.post('/loanproducts', salaryProduct({ name: 'G1', shortName: 'G1', fundSourceAccountId: 999 })).expect(404);
      expect(firstCode(missing)).to.equal('error.msg.glaccount.id.invalid');
      // GL 30 is interest income, not an asset.
      const type = await admin.post('/loanproducts', salaryProduct({ name: 'G2', shortName: 'G2', loanPortfolioAccountId: 30 })).expect(403);
      expect(firstCode(type)).to.equal('error.msg.loanPortfolioAccountId.invalid.account.type');
      // A fund source may be a liability (a funder's account), as in Fineract.
      await admin.post('/loanproducts', salaryProduct({ name: 'G3', shortName: 'G3', fundSourceAccountId: 18 })).expect(200);
      const header = await admin.post('/loanproducts', salaryProduct({ name: 'G4', shortName: 'G4', fundSourceAccountId: 2 })).expect(403);
      expect(firstCode(header)).to.equal('error.msg.fundSourceAccountId.invalid.account.usage');
      await admin.put('/glaccounts/13', { disabled: true }).expect(200);
      const disabled = await admin.post('/loanproducts', salaryProduct({ name: 'G5', shortName: 'G5', fundSourceAccountId: 13 })).expect(403);
      expect(firstCode(disabled)).to.equal('error.msg.fundSourceAccountId.account.disabled');
      await admin.put('/glaccounts/13', { disabled: false }).expect(200);
    });

    it('keeps an account a product maps from being disabled, deleted or retyped (BR-ACC-06)', async function () {
      expect(firstCode(await admin.put('/glaccounts/9', { disabled: true }).expect(403))).to.equal('error.msg.glaccount.attached.to.product');
      expect(firstCode(await admin.delete('/glaccounts/9').expect(403))).to.equal('error.msg.glaccount.attached.to.product');
      expect(firstCode(await admin.put('/glaccounts/9', { usage: 2 }).expect(403))).to.equal('error.msg.glaccount.attached.to.product');
      // Renaming is fine.
      await admin.put('/glaccounts/9', { name: 'Loans to customers' }).expect(200);
    });

    it('refuses charges that do not exist or are inactive', async function () {
      const missing = await admin.post('/loanproducts', salaryProduct({ name: 'C1', shortName: 'C1', charges: [{ id: 99 }] })).expect(404);
      expect(firstCode(missing)).to.equal('error.msg.charge.id.invalid');
      const { resourceId } = (await admin.post('/charges', serviceFee({ name: 'Dormant', active: false })).expect(200)).body;
      const inactive = await admin.post('/loanproducts', salaryProduct({ name: 'C2', shortName: 'C2', charges: [resourceId] })).expect(403);
      expect(firstCode(inactive)).to.equal('error.msg.charge.is.not.active');
    });

    it('takes back its own template echo, changing only what changed and versioning the terms (P3, FR-LP-04)', async function () {
      const echo = (await veend.get('/loanproducts/1?template=true').expect(200)).body;
      expect(echo.transactionProcessingStrategyOptions).to.be.an('array');
      const same = await veend.put('/loanproducts/1', { ...echo, locale: 'en' }).expect(200);
      // Nothing changed: Fineract-Mod leaves out an empty `changes` (src/platform/commands/result.ts).
      expect(same.body).to.deep.equal({ resourceId: 1 });

      const res = await veend.put('/loanproducts/1', { ...echo, name: 'Salary advance (new)', principal: 120000, locale: 'en' }).expect(200);
      expect(res.body).to.deep.equal({ resourceId: 1, changes: { principal: 120000, name: 'Salary advance (new)' } });
      const p = (await reader.get('/loanproducts/1').expect(200)).body;
      expect(p).to.include({ name: 'Salary advance (new)', principal: 120000, version: 2 });

      // A name change alone does not add a version.
      await veend.put('/loanproducts/1', { name: 'Salary advance', locale: 'en' }).expect(200);
      const versions = (await reader.get('/loanproducts/1/versions').expect(200)).body;
      expect(versions.map((v: { version: number }) => v.version)).to.deep.equal([1, 2]);
      expect(versions[0].terms.principal.default).to.equal('100000');
      expect(versions[1].terms.principal.default).to.equal('120000');
      await reader.get('/loanproducts/99/versions').expect(404);
    });

    it('refuses Fineract features it does not offer unless they are at their default', async function () {
      await admin.put('/loanproducts/1', { multiDisburseLoan: false, includeInBorrowerCycle: false, fundId: null }).expect(200);
      const res = await admin.put('/loanproducts/1', { multiDisburseLoan: true }).expect(400);
      expect(firstCode(res)).to.equal('error.msg.parameter.unsupported');
      const unknown = await admin.put('/loanproducts/1', { colour: 'blue' }).expect(400);
      expect(firstParam(unknown)).to.equal('colour');
    });

    it('drops the GL mappings when accounting is switched off', async function () {
      const res = await admin.put('/loanproducts/2', { accountingRule: 1 }).expect(200);
      expect(res.body.changes).to.include({ accountingRule: 1, glMappings: true });
      const p = (await reader.get('/loanproducts/2').expect(200)).body;
      expect(p.accountingRule).to.deep.include({ id: 1 });
      expect(p).to.not.have.property('accountingMappings');
    });

    it('shows a closed product as inactive', async function () {
      await admin.put('/loanproducts/2', { startDate: '01 January 2000', closeDate: '31 December 2000', dateFormat: 'dd MMMM yyyy', locale: 'en' }).expect(200);
      const p = (await reader.get('/loanproducts/2').expect(200)).body;
      expect(p).to.include({ status: 'loanProduct.inActive' });
      expect(p.closeDate).to.deep.equal([2000, 12, 31]);
      const bad = await admin.put('/loanproducts/2', { closeDate: '31 December 1999', dateFormat: 'dd MMMM yyyy', locale: 'en' }).expect(400);
      expect(firstCode(bad)).to.equal('validation.msg.loanproduct.closeDate.is.less.than.startDate');
    });

    it('keeps a charge attached to a product from being deleted or changing kind (BR-CHG-07)', async function () {
      const kind = await admin.put('/charges/1', { penalty: true }).expect(403);
      expect(firstCode(kind)).to.equal('error.msg.charge.update.not.allowed.charge.attached.to.loan.product');
      const del = await admin.delete('/charges/1').expect(403);
      expect(firstCode(del)).to.equal('error.msg.charge.cannot.be.deleted.it.is.already.used.in.products');
    });
  });

  describe('/loans/template (L1)', function () {
    let clientId: number;

    before(async function () {
      const res = await admin.post('/clients', { firstname: 'Ada', lastname: 'Okafor', officeId: 1, legalFormId: 1, active: false }).expect(200);
      clientId = res.body.clientId;
    });

    it('resolves the product\'s defaults and charges for the client, with the fields veend-tenant sends back', async function () {
      const t = (await veend.get(`/loans/template?activeOnly=true&clientId=${clientId}&productId=1&staffInSelectedOfficeOnly=true&templateType=individual`).expect(200)).body;
      expect(t).to.include({ clientId, clientName: 'Ada Okafor', clientOfficeId: 1, loanProductId: 1, repaymentEvery: 1, interestRatePerPeriod: 5, transactionProcessingStrategyId: 1, principal: 120000 });
      expect(t.termPeriodFrequencyType).to.deep.include({ id: 2 });
      expect(t.repaymentFrequencyType).to.deep.include({ id: 2 });
      expect(t.amortizationType).to.deep.include({ id: 1 });
      expect(t.interestType).to.deep.include({ id: 1 });
      expect(t.interestCalculationPeriodType).to.deep.include({ id: 1 });
      expect(t.charges).to.have.length(1);
      expect(t.charges[0]).to.include({ chargeId: 1, amount: 2.5, percentage: 2.5 });
      // Product 2 is closed, so activeOnly leaves it out.
      expect(t.productOptions.map((o: { id: number }) => o.id)).to.not.include(2);
      const all = (await reader.get(`/loans/template?clientId=${clientId}&templateType=individual`).expect(200)).body;
      expect(all.productOptions.map((o: { id: number }) => o.id)).to.include(2);
      expect(all).to.not.have.property('loanProductId');
    });

    it('answers 404 for an unknown client or product, and 400 for other template types', async function () {
      expect(firstCode(await reader.get('/loans/template?clientId=999&templateType=individual').expect(404))).to.equal('error.msg.client.id.invalid');
      expect(firstCode(await reader.get(`/loans/template?clientId=${clientId}&productId=999`).expect(404))).to.equal('error.msg.loanproduct.id.invalid');
      await reader.get(`/loans/template?clientId=${clientId}&templateType=group`).expect(400);
      await as('READ_LOANPRODUCT').get(`/loans/template?clientId=${clientId}`).expect(403);
    });
  });

  describe('/loans?command=calculateLoanSchedule (L2)', function () {
    let clientId: number;

    before(async function () {
      const res = await admin.post('/clients', { firstname: 'Bola', lastname: 'Adeyemi', officeId: 1, legalFormId: 1, active: false }).expect(200);
      clientId = res.body.clientId;
    });

    /** veend-tenant's eligibility request (`calculateLoan`), with the template's values sent back. */
    const eligibility = (overrides: object = {}) => ({
      productId: 1,
      clientId,
      loanType: 'individual',
      principal: 100000,
      loanTermFrequency: 3,
      loanTermFrequencyType: 2,
      numberOfRepayments: 3,
      repaymentEvery: 1,
      repaymentFrequencyType: 2,
      interestRatePerPeriod: 5,
      amortizationType: 1,
      interestType: 1,
      interestCalculationPeriodType: 1,
      expectedDisbursementDate: '15 January 2024',
      submittedOnDate: '15 January 2024',
      transactionProcessingStrategyId: 1,
      charges: [{ chargeId: 1, amount: 2 }],
      dateFormat: 'dd MMMM yyyy',
      locale: 'en',
      ...overrides
    });
    const calculate = (body: object, who = veend) => who.post('/loans?command=calculateLoanSchedule', body);

    it('returns Fineract\'s schedule with the totals and periods veend-tenant reads', async function () {
      const s = (await calculate(eligibility()).expect(200)).body;
      expect(s).to.include({
        loanTermInDays: 91,
        totalPrincipalDisbursed: 100000,
        totalPrincipalExpected: 100000,
        totalPrincipalPaid: 0,
        totalInterestCharged: 15000,
        // The 2% instalment fee on each period's principal: 666.67 three times.
        totalFeeChargesCharged: 2000.01,
        totalPenaltyChargesCharged: 0,
        totalRepaymentExpected: 117000.01,
        totalOutstanding: 0
      });
      expect(s.currency).to.include({ code: 'NGN', decimalPlaces: 2 });
      expect(s.periods).to.have.length(4);
      expect(s.periods[0]).to.include({ principalDisbursed: 100000, feeChargesDue: 0 });
      expect(s.periods[0].dueDate).to.deep.equal([2024, 1, 15]);
      expect(s.periods[1]).to.include({
        period: 1,
        daysInPeriod: 31,
        principalDue: 33333.33,
        interestDue: 5000,
        feeChargesDue: 666.67,
        totalDueForPeriod: 39000,
        totalOutstandingForPeriod: 39000,
        principalLoanBalanceOutstanding: 66666.67
      });
      expect(s.periods[1].fromDate).to.deep.equal([2024, 1, 15]);
      expect(s.periods[1].dueDate).to.deep.equal([2024, 2, 15]);
      expect(s.periods[3].dueDate).to.deep.equal([2024, 4, 15]);
      expect(s.periods[3]).to.include({ principalDue: 33333.34, principalLoanBalanceOutstanding: 0 });
    });

    it('takes a declining-balance request and a first repayment date', async function () {
      const s = (
        await calculate(eligibility({ interestType: 0, interestRatePerPeriod: 3, repaymentsStartingFromDate: '28 February 2024', charges: [] })).expect(200)
      ).body;
      expect(s.periods.slice(1).map((p: { dueDate: number[] }) => p.dueDate)).to.deep.equal([
        [2024, 2, 28],
        [2024, 3, 28],
        [2024, 4, 28]
      ]);
      expect(s.totalFeeChargesCharged).to.equal(0);
    });

    it('refuses a structure that does not add up, with Fineract\'s codes', async function () {
      const term = await calculate(eligibility({ loanTermFrequency: 4 })).expect(400);
      expect(firstCode(term)).to.equal('validation.msg.loan.loanTermFrequency.greater.than.repayment.structure.suggests');
      const types = await calculate(eligibility({ loanTermFrequencyType: 1 })).expect(400);
      expect(firstCode(types)).to.equal('validation.msg.loan.loanTermFrequencyType.not.the.same.as.repaymentFrequencyType');
      const early = await calculate(eligibility({ repaymentsStartingFromDate: '10 January 2024' })).expect(400);
      expect(firstCode(early)).to.equal('validation.msg.loan.expectedDisbursementDate.cannot.be.after.first.repayment.date');
      const blank = await calculate(eligibility({ principal: null })).expect(400);
      expect(firstCode(blank)).to.equal('validation.msg.loan.principal.cannot.be.blank');
      expect(firstParam(blank)).to.equal('principal');
    });

    it('refuses values outside the product\'s ranges', async function () {
      const principal = await calculate(eligibility({ principal: 600000 })).expect(400);
      expect(firstCode(principal)).to.equal('validation.msg.loan.principal.amount.is.not.within.min.max.range');
      const repayments = await calculate(eligibility({ numberOfRepayments: 9, loanTermFrequency: 9 })).expect(400);
      expect(firstCode(repayments)).to.equal('validation.msg.loan.numberOfRepayments.is.not.within.expected.range');
      const rate = await calculate(eligibility({ interestRatePerPeriod: 12 })).expect(400);
      expect(firstCode(rate)).to.equal('validation.msg.loan.interestRatePerPeriod.amount.is.not.within.min.max.range');
    });

    it('refuses unsupported fields and loan types other than individual', async function () {
      const unsupported = await calculate(eligibility({ isEqualAmortization: true })).expect(400);
      expect(firstCode(unsupported)).to.equal('error.msg.parameter.unsupported');
      expect(firstParam(unsupported)).to.equal('isEqualAmortization');
      await calculate(eligibility({ loanType: 'group' })).expect(400);
    });

    it('answers 404 for an unknown product or charge', async function () {
      expect(firstCode(await calculate(eligibility({ productId: 999 })).expect(404))).to.equal('error.msg.loanproduct.id.invalid');
      expect(firstCode(await calculate(eligibility({ charges: [{ chargeId: 999, amount: 2 }] })).expect(404))).to.equal('error.msg.charge.id.invalid');
      const noAmount = await calculate(eligibility({ charges: [{ chargeId: 1 }] })).expect(400);
      expect(firstCode(noAmount)).to.equal('validation.msg.loan.charges.amount.cannot.be.blank');
      expect(firstParam(noAmount)).to.equal('charges[1][amount]');
      expect(firstCode(await calculate(eligibility({ productId: undefined })).expect(400))).to.equal('validation.msg.loan.productId.cannot.be.blank');
    });

    it('answers 403 for terms the engine cannot schedule', async function () {
      const res = await calculate(eligibility({ graceOnPrincipalPayment: 3 })).expect(403);
      expect(code(res)).to.equal('validation.msg.domain.rule.violation');
      expect(firstCode(res)).to.equal('error.msg.loan.schedule.cannot.be.generated');
    });

    it('needs CALCULATE_LOANSCHEDULE, and serves no other loan command yet', async function () {
      await calculate(eligibility(), as('CALCULATE_LOANSCHEDULE')).expect(200);
      await calculate(eligibility(), as('READ_LOAN')).expect(403);
      const other = await veend.post('/loans?command=approve', eligibility()).expect(400);
      expect(firstCode(other)).to.equal('validation.msg.loan.command.is.not.one.of.expected.enumerations');
    });
  });
});
