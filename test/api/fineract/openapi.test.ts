/**
 * Keeps the provisional OpenAPI document (docs/api/fineract-mod-openapi.json) in step with the code:
 * the shared schemas list exactly the fields the code produces, every documented path is served,
 * and every documented error example carries the status and code our factories produce.
 */

import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { createFineractRouter, FINERACT_MAX_BODY_BYTES } from '../../../src/api/fineract/router.js';
import { COMMAND_RESULT_FIELDS, enumOption } from '../../../src/api/fineract/serializers.js';
import { FINERACT_RESOURCES } from '../../../src/api/fineract/resources.js';
import { tenantData } from '../../../src/api/fineract/tenants.js';
import { userData } from '../../../src/api/fineract/authentication.js';
import { auditData } from '../../../src/api/fineract/makercheckers.js';
import { auditData as auditEntryData } from '../../../src/api/fineract/audits.js';
import { appUserData } from '../../../src/api/fineract/users.js';
import { roleData } from '../../../src/api/fineract/roles.js';
import {
  currencyData,
  holidayData,
  officeData,
  paymentTypeData,
  staffData,
  workingDaysData
} from '../../../src/api/fineract/organisation.js';
import { clientData, searchData } from '../../../src/api/fineract/clients.js';
import { columnHeader, datatableData } from '../../../src/api/fineract/datatables.js';
import type { Client } from '../../../src/kernel/clients/contract.js';
import { chargeData, currencyLookup } from '../../../src/api/fineract/charges.js';
import { loanProductData, type ProductLookups } from '../../../src/api/fineract/loanproducts.js';
import { loanChargeTemplateData, productDefaults } from '../../../src/api/fineract/loans.js';
import { loanScheduleData } from '../../../src/api/fineract/loan-schedule.js';
import { glAccountData, templateOptions } from '../../../src/api/fineract/glaccounts.js';
import { glClosureData } from '../../../src/api/fineract/glclosures.js';
import { journalEntryData } from '../../../src/api/fineract/journalentries.js';
import { cobRunData } from '../../../src/api/fineract/cobruns.js';
import { criteriaData, entryData, lineData } from '../../../src/api/fineract/provisioning.js';
import { Money } from '../../../src/platform/money/index.js';
import { configurationData } from '../../../src/api/fineract/configurations.js';
import { generateSchedule } from '../../../src/kernel/schedule/contract.js';
import { toTerms, type Charge, type LoanProduct } from '../../../src/capabilities/lending/contract.js';
import {
  conflict,
  domainRuleViolation,
  notFound,
  parameterError,
  payloadTooLarge,
  serverSideError,
  serviceUnavailable,
  tooManyRequests,
  unAuthenticated,
  validationErrors,
  type FineractApiError
} from '../../../src/api/fineract/errors.js';

interface Schema {
  required?: string[];
  properties?: Record<string, unknown>;
}

interface OpenApiDoc {
  openapi: string;
  servers: Array<{ url: string }>;
  paths: Record<string, Record<string, { responses: Record<string, unknown> } | unknown[]>>;
  components: {
    schemas: Record<string, Schema>;
    responses: Record<string, { content: { 'application/json': { example: Record<string, unknown> } } }>;
  };
}

const doc = JSON.parse(
  readFileSync(new URL('../../../docs/api/fineract-mod-openapi.json', import.meta.url), 'utf8')
) as OpenApiDoc;

const keys = (o: object) => Object.keys(o).sort();
const props = (name: string) => keys(doc.components.schemas[name].properties ?? {});

describe('Provisional OpenAPI document (docs/api)', () => {
  it('is OpenAPI 3.0 and serves under the Fineract base path', () => {
    expect(doc.openapi).to.match(/^3\.0\./);
    expect(doc.servers.map((s) => s.url)).to.deep.equal(['/fineract-provider']);
  });

  it('CommandProcessingResult lists exactly the fields the serializer emits', () => {
    expect(props('CommandProcessingResult')).to.deep.equal([...COMMAND_RESULT_FIELDS].sort());
  });

  it('ApiGlobalErrorResponse and ApiParameterError list exactly the keys the factories produce', () => {
    const body = validationErrors([parameterError('validation.msg.x.cannot.be.blank', 'x is mandatory', 'x')]).body;
    expect(props('ApiGlobalErrorResponse')).to.deep.equal(keys(body));
    expect(props('ApiParameterError')).to.deep.equal(keys(body.errors![0]));
    expect(doc.components.schemas.ApiParameterError.required!.slice().sort()).to.deep.equal(keys(body.errors![0]));
    expect(props('ApiErrorMessageArg')).to.deep.equal(['value']);
    expect(props('EnumOption')).to.deep.equal(keys(enumOption(1, 'c', 'v')));
  });

  it('UserData lists exactly the fields /userdetails returns', () => {
    const data = userData({ tenantKey: 'alpha', actorType: 'SERVICE', actorId: 'c', permissions: [], roles: [] });
    expect(props('UserData')).to.deep.equal(keys(data));
  });

  it('AuditData lists exactly the fields the maker-checker inbox returns', () => {
    const entry = auditData({
      commandId: 1,
      type: 'CREATE_CLIENT',
      permission: 'CREATE_CLIENT',
      input: {},
      makerType: 'SERVICE',
      makerId: 'svc',
      status: 'PENDING',
      submittedAt: new Date(),
      expiresAt: new Date(),
      actionName: 'CREATE',
      entityName: 'CLIENT'
    });
    expect(props('AuditData')).to.deep.equal(keys(entry));
  });

  describe('Users, roles and audits schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const role = { id: 2, name: 'AUDITOR', description: 'Reads everything', disabled: false };
    const user = appUserData(
      {
        id: 1,
        username: 'ada',
        firstname: 'Ada',
        lastname: 'Okafor',
        email: 'ada@example.com',
        officeId: 1,
        staffId: 1,
        passwordNeverExpires: false,
        hasPassword: true,
        roleIds: [2]
      },
      {
        offices: new Map(),
        staff: new Map([
          [1, { id: 1, firstname: 'Chi', lastname: 'Eze', displayName: 'Eze, Chi', officeId: 1, officeName: 'Head Office', isLoanOfficer: false, isActive: true }]
        ]),
        roles: new Map([[2, role]])
      }
    );
    const entry = auditEntryData({
      id: 1,
      type: 'CREATE_CLIENT',
      actionName: 'CREATE',
      entityName: 'CLIENT',
      entity: 'client',
      resourceId: 1,
      status: 'SUCCEEDED',
      maker: 'ada',
      madeOn: new Date(),
      checker: 'bo',
      checkedOn: new Date(),
      payload: {},
      heldCommandId: 1,
      businessDate: '2027-01-04'
    });
    const cases: Record<string, object> = {
      RoleData: roleData(role),
      AppUserData: { ...user, availableRoles: [] },
      AppUserStaffData: user.staff!,
      AuditEntryData: entry
    };
    for (const [name, data] of Object.entries(cases)) {
      it(name, () => expect(props(name)).to.deep.equal(keys(data)));
    }
  });

  describe('Lending schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const NGN = { code: 'NGN', name: 'Nigerian Naira', decimalPlaces: 2, inMultiplesOf: 0, displaySymbol: '₦', enabled: true };
    const fee: Charge = {
      id: 1, name: 'Loan service fee', currencyCode: 'NGN', amount: '2', timeType: 8, calculationType: 2, paymentMode: 0,
      penalty: false, active: true, minCap: '500', maxCap: '5000', feeInterval: 1, feeFrequency: 2
    };
    const penalty: Charge = { ...fee, id: 2, name: 'Late fee', timeType: 9, penalty: true };
    const product: LoanProduct = {
      id: 1, name: 'Salary advance', shortName: 'SAL', description: 'Payday', externalId: 'SA-1', isSystem: false,
      startDate: '2027-01-01', closeDate: '2030-12-31', version: 1, delinquencyBucketId: 1,
      terms: toTerms({
        currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, installmentAmountInMultiplesOf: 100,
        principal: '100000', minPrincipal: '10000', maxPrincipal: '500000',
        numberOfRepayments: 3, minNumberOfRepayments: 1, maxNumberOfRepayments: 6, repaymentEvery: 1, repaymentFrequencyType: 2,
        interestRatePerPeriod: '5', minInterestRatePerPeriod: '2.5', maxInterestRatePerPeriod: '10', interestRateFrequencyType: 2,
        interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1, allowPartialPeriodInterestCalcualtion: false,
        daysInYearType: 1, daysInMonthType: 1, transactionProcessingStrategyCode: 'mifos-standard-strategy',
        graceOnPrincipalPayment: 0, graceOnInterestPayment: 0, graceOnInterestCharged: 0, inArrearsTolerance: '0', graceOnArrearsAgeing: 0,
        overdueDaysForNPA: 90, accountingRule: 4, canUseForTopup: false, charges: [1]
      }),
      glMappings: [
        { role: 'FUND_SOURCE', glAccountId: 5 },
        { role: 'FUND_SOURCE', glAccountId: 11, paymentTypeId: 1 },
        { role: 'INCOME_FROM_FEES', glAccountId: 32, chargeId: 1 },
        { role: 'INCOME_FROM_PENALTIES', glAccountId: 31, chargeId: 2 }
      ]
    };
    const lookups: ProductLookups = {
      currencies: [NGN],
      charges: new Map([[1, fee], [2, penalty]]),
      paymentTypes: new Map([[1, { id: 1, name: 'Manual', description: 'Manual', isCashPayment: false, position: 1, codeName: 'MANUAL', isSystemDefined: true, isActive: true }]]),
      buckets: new Map([[1, { id: 1, name: 'CBN', isDefault: true, ranges: [{ id: 4, classification: 'LOST', minimumAgeDays: 91, maximumAgeDays: 120 }] }]]),
      businessDate: '2027-01-04'
    };
    const data = loanProductData(product, lookups);
    const template = {
      clientId: 1, clientAccountNo: '000000001', clientName: 'Ada Okafor', clientOfficeId: 1,
      ...productDefaults(product, lookups),
      timeline: { expectedDisbursementDate: [2027, 1, 4] },
      productOptions: [{ id: 1, name: 'Salary advance' }]
    };
    // Business date after the first due date, so the overdue fields are present.
    const schedule = loanScheduleData(
      generateSchedule({
        currency: { code: 'NGN', digits: 2, inMultiplesOf: 0 }, rounding: 'HALF_EVEN', principal: '100000', expectedDisbursementDate: '2027-01-04',
        numberOfRepayments: 3, repaymentEvery: 1, repaymentFrequency: 'MONTHS', loanTermFrequency: 3, interestRatePerPeriod: '5', interestRatePer: 'MONTH',
        interestMethod: 'FLAT', amortization: 'EQUAL_INSTALLMENTS', interestCalculationPeriod: 'SAME_AS_REPAYMENT_PERIOD', allowPartialPeriodInterest: false,
        daysInYear: 'ACTUAL', daysInMonth: 'ACTUAL', grace: { principalPayment: 0, interestPayment: 0, interestCharged: 0 }
      }),
      currencyLookup([NGN])('NGN'),
      '2027-03-01'
    );
    const cases: Record<string, object> = {
      ChargeData: chargeData(fee, currencyLookup([NGN])),
      LoanProductData: data,
      DelinquencyBucketData: data.delinquencyBucket!,
      DelinquencyRangeData: data.delinquencyBucket!.ranges[0]!,
      PaymentChannelToFundSourceMappingData: data.paymentChannelToFundSourceMappings![0],
      ChargeToIncomeAccountMappingData: data.feeToIncomeAccountMappings![0],
      LoanProductAccountingMappings: Object.fromEntries(
        ['fundSourceAccount', 'loanPortfolioAccount', 'transfersInSuspenseAccount', 'interestOnLoanAccount', 'incomeFromFeeAccount',
         'incomeFromPenaltyAccount', 'incomeFromRecoveryAccount', 'writeOffAccount', 'overpaymentLiabilityAccount',
         'receivableInterestAccount', 'receivableFeeAccount', 'receivablePenaltyAccount', 'interestInSuspenseAccount'].map((k) => [k, { id: 1 }])
      ),
      LoanChargeTemplateData: loanChargeTemplateData(fee, currencyLookup([NGN])),
      LoanTemplateData: template,
      LoanScheduleData: schedule,
      LoanScheduleDisbursementPeriodData: schedule.periods[0]!,
      LoanScheduleRepaymentPeriodData: schedule.periods[1]!
    };
    for (const [name, value] of Object.entries(cases)) {
      it(name, () => expect(props(name)).to.deep.equal(keys(value)));
    }
    it('LoanProductAccountingMappings names a key per GL role', async () => {
      const { GL_ROLES } = await import('../../../src/capabilities/lending/contract.js');
      expect(props('LoanProductAccountingMappings')).to.deep.equal(GL_ROLES.map((r) => r.mappingKey).sort());
    });
  });

  it('GlobalConfigurationPropertyData lists exactly the fields the serializer emits (every optional field set)', () => {
    const c = { id: 1, name: 'x', enabled: true, value: 3, dateValue: '2026-12-11', stringValue: 's', trapDoor: false, description: 'd' };
    expect(props('GlobalConfigurationPropertyData')).to.deep.equal(keys(configurationData(c)));
  });

  it('TenantData lists exactly the fields GET /tenants/{key} returns', () => {
    const record = {
      key: 'alpha',
      schema: 't_alpha',
      name: 'A',
      type: 'LENDER',
      status: 'ACTIVE',
      timezone: 'UTC',
      baseCurrency: 'NGN',
      sandboxOf: 'other',
      config: { coaTemplate: 'x' },
      createdAt: new Date(),
      updatedAt: new Date()
    } as const;
    expect(props('TenantData')).to.deep.equal(keys(tenantData(record)));
  });

  describe('Organisation schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const lookup = [{ id: 1, name: 'Head Office', nameDecorated: 'Head Office' }];
    const cases: Record<string, object> = {
      OfficeData: {
        ...officeData({ id: 2, name: 'Lagos', externalId: 'L1', openingDate: '2027-01-04', hierarchy: '.2.', parentId: 1, parentName: 'Head Office' }),
        allowedParents: lookup
      },
      StaffData: {
        ...staffData({
          id: 1,
          firstname: 'Ada',
          lastname: 'Okafor',
          displayName: 'Okafor, Ada',
          officeId: 1,
          officeName: 'Head Office',
          isLoanOfficer: true,
          isActive: true,
          externalId: 'S1',
          mobileNo: '0800',
          emailAddress: 'a@example.com',
          joiningDate: '2027-01-04'
        }),
        allowedOffices: lookup
      },
      CurrencyData: currencyData({ code: 'NGN', name: 'Nigerian Naira', decimalPlaces: 2, inMultiplesOf: 0, displaySymbol: '₦', enabled: true }),
      PaymentTypeData: paymentTypeData({
        id: 1,
        name: 'Manual',
        description: 'd',
        isCashPayment: false,
        position: 1,
        codeName: 'MANUAL',
        isSystemDefined: true,
        isActive: true
      }),
      HolidayData: {
        ...holidayData(
          {
            id: 1,
            name: 'H',
            description: 'd',
            fromDate: '2027-01-01',
            toDate: '2027-01-02',
            reschedulingType: 2,
            repaymentsRescheduledTo: '2027-01-04',
            status: 'ACTIVE',
            officeIds: [1]
          },
          1
        ),
        offices: lookup
      },
      WorkingDaysData: {
        ...workingDaysData({
          recurrence: 'FREQ=WEEKLY;INTERVAL=1;BYDAY=MO',
          repaymentRescheduleType: 1,
          extendTermForDailyRepayments: false,
          extendTermForRepaymentsOnHolidays: false
        }),
        repaymentRescheduleOptions: []
      }
    };
    for (const [name, data] of Object.entries(cases)) {
      it(name, () => expect(props(name)).to.deep.equal(keys(data)));
    }
  });

  describe('Clients schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const client: Client = {
      id: 1,
      accountNo: '000000001',
      externalId: 'E1',
      status: 300,
      legalForm: 1,
      officeId: 1,
      officeName: 'Head Office',
      staffId: 1,
      staffName: 'Officer, Lola',
      firstname: 'Ada',
      middlename: 'N',
      lastname: 'Okafor',
      fullname: 'Ada N Okafor',
      displayName: 'Ada N Okafor',
      mobileNo: '+2348031234567',
      emailAddress: 'a@example.com',
      dateOfBirth: '1990-01-01',
      submittedOn: '2027-01-04',
      submittedBy: 'svc',
      activationDate: '2027-01-04',
      activatedBy: 'svc',
      closedOn: '2027-02-01',
      closedBy: 'svc',
      hasBvn: true,
      hasNin: true,
      attributes: {},
      version: 1
    };
    it('ClientData', () => expect(props('ClientData')).to.deep.equal(keys(clientData(client, { bvn: '22212345678', nin: '70011122233' }))));
    it('ClientTimeline (active and closed together)', () => {
      const timeline = { ...clientData(client).timeline, ...clientData({ ...client, status: 600 }).timeline };
      expect(props('ClientTimeline')).to.deep.equal(keys(timeline));
    });
    it('SearchData', () => expect(props('SearchData')).to.deep.equal(keys(searchData(client))));
  });

  describe('Accounting schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const header = { id: 1, hierarchy: '.', glCode: '10000', name: 'Assets', type: 1 as const, usage: 2 as const, manualEntriesAllowed: false, disabled: false };
    const detail = { ...header, id: 5, parentId: 1, hierarchy: '.5.', glCode: '11100', name: 'Bank', usage: 1 as const, tagId: 3, description: 'Operating' };
    const headers = ([1, 2, 3, 4, 5] as const).map((type, i) => ({ ...header, id: i + 1, type }));
    const options = templateOptions(headers);
    it('GLAccountData', () => expect(props('GLAccountData')).to.deep.equal(keys(glAccountData(detail, '0'))));
    it('GLAccountTemplate', () =>
      expect(props('GLAccountTemplate')).to.deep.equal(keys({ disabled: false, manualEntriesAllowed: true, type: {}, usage: {}, ...options }))
    );
    it('GLAccountWithTemplateData', () => expect(props('GLAccountWithTemplateData')).to.deep.equal(keys({ ...glAccountData(detail, '0'), ...options })));
  });

  describe('Ledger schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const closure = {
      id: 1, officeId: 1, officeName: 'Head Office', closingDate: '2026-11-30', deleted: false, comments: 'Month end',
      createdDate: '2026-12-01', lastUpdatedDate: '2026-12-01', createdBy: 'mary', lastUpdatedBy: 'mary'
    };
    it('GLClosureData', () => expect(props('GLClosureData')).to.deep.equal(keys({ ...glClosureData(closure), allowedOffices: [] })));
    const line = {
      id: 1, entryId: 1, officeId: 1, officeName: 'Head Office', glAccountId: 5, glAccountName: 'Bank', glAccountCode: '11100', glAccountType: 1 as const,
      transactionDate: '2026-12-01', submittedOnDate: '2026-12-01', side: 'DEBIT' as const, amount: '100.000000', currencyCode: 'NGN', transactionId: 'L1',
      manualEntry: false, loanId: 7, clientId: 3, event: 'DISBURSEMENT', role: 'FUND_SOURCE', createdBy: 'mary', createdDate: '2026-12-01',
      comments: 'x', referenceNumber: 'r', reversed: false, reversesEntryId: 2, paymentTypeId: 1,
      organizationRunningBalance: '100.000000', officeRunningBalance: '100.000000'
    };
    const NGN = { code: 'NGN', name: 'Nigerian Naira', decimalPlaces: 2, inMultiplesOf: 0, displaySymbol: '₦', enabled: true };
    it('JournalEntryData', () => expect(props('JournalEntryData')).to.deep.equal(keys(journalEntryData(line, currencyLookup([NGN])))));
  });

  describe('COB run schemas list exactly the fields /cobruns returns', () => {
    const run = { id: 3, cobDate: '2026-12-10', status: 'SUCCEEDED' as const, commandId: 9, startedAt: '2026-12-11T00:01:00Z', finishedAt: '2026-12-11T00:02:00Z', itemsTotal: 2, itemsDone: 2, itemsFailed: 0, stats: {} };
    it('CobRunData', () => expect(props('CobRunData')).to.deep.equal(keys(cobRunData(run))));
    it('CobPartitionData and CobItemFailureData', () => {
      expect(props('CobPartitionData')).to.deep.equal(keys({ runId: 1, target: 'LOAN', idx: 0, fromId: 1, toId: 2, items: 2, status: 'SUCCEEDED', attempts: 1 }));
      expect(props('CobItemFailureData')).to.deep.equal(keys({ target: 'LOAN', itemId: 1, step: 'ACCRUAL', code: 'x', message: 'x', attempts: 1 }));
    });
  });

  describe('Provisioning schemas list exactly the fields the serializers emit (every optional field set)', () => {
    const account = { id: 37, glCode: '12900', name: 'Allowance for loan losses' };
    it('ProvisioningCriteriaData', () =>
      expect(props('ProvisioningCriteriaData')).to.deep.equal(
        keys(
          criteriaData({
            id: 1,
            name: 'CBN',
            exposureBasis: 'TOTAL_OUTSTANDING_PRINCIPAL',
            createdBy: 'system',
            products: [{ id: 1, name: 'Advance' }],
            definitions: [{ id: 1, categoryId: 1, categoryName: 'PERFORMING', minAge: 0, maxAge: 0, percentage: '1', liabilityAccount: account, expenseAccount: { ...account, id: 25 } }]
          })
        )
      ));
    it('ProvisioningDefinitionData and ProvisioningLoanProductData', () => {
      const c = criteriaData({
        id: 1, name: 'CBN', exposureBasis: 'TOTAL_OUTSTANDING', createdBy: 'system', products: [{ id: 1, name: 'Advance' }],
        definitions: [{ id: 1, categoryId: 1, categoryName: 'PERFORMING', minAge: 0, maxAge: 0, percentage: '1', liabilityAccount: account, expenseAccount: account }]
      });
      expect(props('ProvisioningDefinitionData')).to.deep.equal(keys(c.definitions![0]!));
      expect(props('ProvisioningLoanProductData')).to.deep.equal(keys(c.loanProducts![0]!));
    });
    it('ProvisioningEntryData', () =>
      expect(props('ProvisioningEntryData')).to.deep.equal(
        keys(
          entryData(
            {
              id: 1, runDate: '2027-01-31', status: 'POSTED', source: 'SNAPSHOT', previousEntryId: 0, createdBy: 'ops', createdById: 1, modifiedBy: 'ops', modifiedById: 1,
              postedBy: 'ops', postedOn: '2027-02-01',
              reserved: [{ currency: 'NGN', amount: '10' }, { currency: 'USD', amount: '1' }]
            },
            true
          )
        )
      ));
    it('ProvisioningLineData', () => {
      const NGN = (v: number) => Money.of(v, 'NGN');
      const line = {
        entryId: 1, officeId: 1, officeName: 'Head Office', currency: 'NGN', productId: 1, productName: 'Advance', categoryId: 1, categoryName: 'PERFORMING',
        liabilityAccountId: 37, liabilityAccount: account, expenseAccountId: 25, expenseAccount: account, criteriaId: 1, exposureBasis: 'TOTAL_OUTSTANDING_PRINCIPAL' as const,
        percentage: '1', loanCount: 1, overdueDays: 0, exposure: NGN(100), reserved: NGN(1), previous: NGN(0), delta: NGN(1), journalEntryId: 9
      };
      expect(props('ProvisioningLineData')).to.deep.equal(keys(lineData(line)));
    });
  });

  describe('DataTables schemas list exactly the fields the serializers emit', () => {
    const datatable = {
      id: 1,
      name: 'kyc',
      apptable: 'm_client' as const,
      entitySubType: 'PERSON' as const,
      registered: true,
      systemDefined: false,
      columns: [{ name: 'employer', type: 'String' as const, length: 20, mandatory: true, unique: false, indexed: true }]
    };
    it('DatatableData', () => expect(props('DatatableData')).to.deep.equal(keys(datatableData(datatable))));
    it('ColumnHeaderData', () => expect(props('ColumnHeaderData')).to.deep.equal(keys(columnHeader(datatable.columns[0]))));
  });

  const factories: Record<string, FineractApiError> = {
    BadRequest: validationErrors([parameterError('validation.msg.x.cannot.be.blank', 'x', 'x')]),
    Unauthenticated: unAuthenticated(),
    Forbidden: domainRuleViolation('error.msg.x', 'x'),
    NotFound: notFound('error.msg.x.id.invalid', 'x', 7),
    Conflict: conflict('unknown', 'LOCK_TIMEOUT'),
    PayloadTooLarge: payloadTooLarge(FINERACT_MAX_BODY_BYTES),
    TooManyRequests: tooManyRequests(),
    ServerError: serverSideError(),
    ServiceUnavailable: serviceUnavailable('error.msg.platform.service.unavailable', 'x')
  };

  for (const [name, error] of Object.entries(factories)) {
    it(`response ${name}: example status, code and keys match the factory`, () => {
      const example = doc.components.responses[name].content['application/json'].example;
      expect(example.httpStatusCode).to.equal(String(error.status));
      expect(example.userMessageGlobalisationCode).to.equal(error.body.userMessageGlobalisationCode);
      expect(keys(example)).to.deep.equal(keys(error.body));
    });
  }

  it('every documented response is checked above', () => {
    expect(keys(doc.components.responses)).to.deep.equal(keys(factories));
  });

  it('every documented path is served, and FINERACT_RESOURCES are all documented', async () => {
    // Default resources; no admin token or principal, so protected routes answer 401 (documented).
    const app = express().use(express.json()).use('/fineract-provider', createFineractRouter({ actuator: { readiness: async () => ({ ready: true }) } }));
    const paths = Object.keys(doc.paths);
    expect(paths).to.not.be.empty;
    for (const path of paths) {
      for (const method of Object.keys(doc.paths[path]).filter((m) => ['get', 'post', 'put', 'delete'].includes(m))) {
        const operation = doc.paths[path][method] as { responses: Record<string, unknown> };
        // encodeURI: a report name may hold a space (`/runreports/Aging Detail`).
        const url = encodeURI(`/fineract-provider${path.replace(/\{[^}]+\}/g, 'alpha')}`);
        const res = await request(app)[method as 'get'](url);
        expect(res.status, `${method.toUpperCase()} ${path}`).to.not.equal(404);
        expect(Object.keys(operation.responses), `${method.toUpperCase()} ${path}`).to.include(String(res.status));
      }
    }
    // A resource is documented by its own path or, while only some of its routes exist, by paths under it
    // (e.g. /datatables/{name}/{id} for /datatables).
    for (const resource of FINERACT_RESOURCES) {
      const base = `/api/v1${resource.path}`;
      expect(paths.some((p) => p === base || p.startsWith(`${base}/`)), resource.path).to.equal(true);
    }
  });
});
