/**
 * Attributes (05-modules/extensibility-datatables.md): the schema builder, the entry merger and the API's
 * value reading, without a database.
 */

import { expect } from 'chai';
import { ZodError } from 'zod';
import { applyEntry } from '../../../../src/kernel/attributes/entries.js';
import type { Datatable } from '../../../../src/kernel/attributes/model.js';
import { entitySchema, entryIssues, documentErrors, canonicalJson } from '../../../../src/kernel/attributes/schema.js';
import { entryData, entryRow, genericResultSet } from '../../../../src/api/fineract/datatables.js';
import { CommandValidationError, DomainRuleError, EntityNotFoundError } from '../../../../src/platform/commands/errors.js';

const kyc: Datatable = {
  id: 10,
  name: 'kyc',
  apptable: 'm_client',
  registered: true,
  systemDefined: false,
  columns: [
    { name: 'employer', type: 'String', length: 10, mandatory: true, unique: false, indexed: false },
    { name: 'salary', type: 'Decimal', mandatory: false, unique: false, indexed: false },
    { name: 'dependants', type: 'Number', mandatory: false, unique: false, indexed: false },
    { name: 'verified', type: 'Boolean', mandatory: false, unique: false, indexed: false },
    { name: 'startDate', type: 'Date', mandatory: false, unique: false, indexed: false },
    { name: 'checkedAt', type: 'DateTime', mandatory: false, unique: false, indexed: false }
  ]
};
const userdata: Datatable = {
  id: 1,
  name: 'userdata',
  apptable: 'm_client',
  registered: true,
  systemDefined: true,
  columns: [{ name: 'email', type: 'String', length: 100, mandatory: false, unique: false, indexed: false }]
};

const codesOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (err) {
    expect(err).to.be.instanceOf(CommandValidationError);
    return ((err as CommandValidationError).zodError as ZodError).issues.map((i) => (i as { params?: { fineractCode: string } }).params!.fineractCode);
  }
  throw new Error('expected a validation error');
};
const write = (over: Partial<Parameters<typeof applyEntry>[0]>) =>
  applyEntry({ datatable: kyc, attributes: {}, current: undefined, data: {}, mode: 'create', entityId: 1, ...over });

describe('kernel/attributes', function () {
  describe('schemas (FR-EXT-01)', function () {
    it('builds one object per datatable plus _legacy, closed to other keys', function () {
      const schema = entitySchema([userdata]);
      expect(schema).to.deep.equal({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        properties: {
          userdata: { type: 'object', additionalProperties: false, properties: { email: { type: 'string', maxLength: 100 } } },
          _legacy: { type: 'object', additionalProperties: { type: 'object' } }
        }
      });
      expect(documentErrors(schema, { userdata: { email: 'a@b.c' }, _legacy: { userdata: { x: 1 } } })).to.deep.equal([]);
      expect(documentErrors(schema, { other: {} })).to.have.length(1);
    });

    it("names each bad value with Fineract's datatable codes", function () {
      const issues = entryIssues(kyc, { employer: 'x'.repeat(11), salary: '1.1234567', dependants: 1.5, verified: 'yes', startDate: '2027-02-30', checkedAt: '2027-01-01' });
      expect(issues.map((i) => (i as unknown as { params: { fineractCode: string } }).params.fineractCode)).to.deep.equal([
        'validation.msg.kyc.employer.exceeds.max.length',
        'validation.msg.kyc.salary.not.a.number',
        'validation.msg.kyc.dependants.not.a.number',
        'validation.msg.kyc.verified.not.a.boolean',
        'validation.msg.kyc.startDate.invalid.date',
        'validation.msg.kyc.checkedAt.invalid.datetime'
      ]);
      expect(entryIssues(kyc, {}).map((i) => i.path)).to.deep.equal([['employer']]);
    });

    it('compares schemas by content, whatever the key order', function () {
      expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).to.equal(canonicalJson({ a: [{ c: 3, d: 2 }], b: 1 }));
    });
  });

  describe('applyEntry (FR-EXT-02, BR-EXT-01)', function () {
    it('creates a row, reporting each value set', function () {
      const r = write({ data: { employer: ' IPPIS ', salary: '150000.50', verified: true } });
      expect(r.entry).to.deep.equal({ employer: 'IPPIS', salary: '150000.50', verified: true });
      expect(r.attributes).to.deep.equal({ kyc: r.entry });
      expect(r.changes).to.deep.equal(r.entry);
    });

    it('needs the row absent to create and present to update or delete', function () {
      expect(() => write({ current: { employer: 'A' } })).to.throw(DomainRuleError).with.property('code', 'error.msg.datatable.entry.duplicate');
      expect(() => write({ mode: 'update' })).to.throw(EntityNotFoundError).with.property('code', 'error.msg.datatable.entry.not.found');
      expect(() => write({ mode: 'delete' })).to.throw(EntityNotFoundError);
    });

    it('merges an update, clears with null or blank, and lists only real changes', function () {
      const current = { employer: 'A', salary: '1.00', verified: false };
      const r = write({ mode: 'update', current, attributes: { kyc: current }, data: { employer: 'A', salary: null, verified: true } });
      expect(r.entry).to.deep.equal({ employer: 'A', verified: true });
      expect(r.changes).to.deep.equal({ salary: null, verified: true });
    });

    it('keeps unknown keys under _legacy, or refuses them when strict', function () {
      const r = write({ data: { employer: 'A', branchCode: 'LG1' }, attributes: { _legacy: { kyc: { old: 1 } } } });
      expect(r.attributes).to.deep.equal({ kyc: { employer: 'A' }, _legacy: { kyc: { old: 1, branchCode: 'LG1' } } });
      expect(r.legacyKeys).to.deep.equal(['branchCode']);
      expect(codesOf(() => write({ data: { employer: 'A', branchCode: 'LG1' }, strict: true }))).to.deep.equal(['error.msg.parameter.unsupported']);
    });

    it('checks mandatory columns on the merged row', function () {
      expect(codesOf(() => write({ data: { salary: '1' } }))).to.deep.equal(['validation.msg.kyc.employer.cannot.be.blank']);
      expect(codesOf(() => write({ mode: 'update', current: { employer: 'A' }, data: { employer: '' } }))).to.deep.equal([
        'validation.msg.kyc.employer.cannot.be.blank'
      ]);
    });

    it('removes the row on delete', function () {
      const r = write({ mode: 'delete', current: { employer: 'A' }, attributes: { kyc: { employer: 'A' }, other: {} } });
      expect(r.attributes).to.deep.equal({ other: {} });
      expect(r.entry).to.equal(undefined);
    });

    it('keeps promoted columns out of attributes (userdata.email is the client email)', function () {
      const r = applyEntry({ datatable: userdata, attributes: {}, current: undefined, data: { email: 'a@b.c' }, mode: 'upsert', entityId: 1 });
      expect(r.attributes).to.deep.equal({ userdata: {} });
      expect(r.tableColumns).to.deep.equal({ email: 'a@b.c' });
      expect(r.entry).to.deep.equal({ email: 'a@b.c' });
    });
  });

  describe('API values (dateFormat, locale)', function () {
    it('reads dates, numbers, booleans and date-times into canonical form', function () {
      const data = entryData(kyc, {
        employer: 'A',
        salary: '1,500.25',
        dependants: '3',
        verified: 'true',
        startDate: '04 January 2027',
        checkedAt: '2027-01-04 09:30',
        dateFormat: 'dd MMMM yyyy',
        locale: 'en',
        unknown: 'kept'
      });
      expect(data).to.deep.equal({
        employer: 'A',
        salary: '1500.25',
        dependants: 3,
        verified: true,
        startDate: '2027-01-04',
        checkedAt: '2027-01-04T09:30:00',
        unknown: 'kept'
      });
    });

    it('takes dateFormat and locale from the enclosing body when a row has none', function () {
      expect(entryData(kyc, { startDate: '04/01/2027' }, { dateFormat: 'dd/MM/yyyy', locale: 'en' })).to.deep.equal({ startDate: '2027-01-04' });
    });

    it('refuses a date without dateFormat, as Fineract does', function () {
      expect(() => entryData(kyc, { startDate: '04 January 2027' })).to.throw().with.property('status', 400);
    });

    it("renders rows in Fineract's shapes", function () {
      const entry = { employer: 'A', salary: '1500.25', startDate: '2027-01-04', checkedAt: '2027-01-04T09:30:00' };
      expect(entryRow(kyc, 7, entry)).to.deep.equal({
        client_id: 7,
        employer: 'A',
        salary: 1500.25,
        dependants: null,
        verified: null,
        startDate: [2027, 1, 4],
        checkedAt: [2027, 1, 4, 9, 30, 0]
      });
      const generic = genericResultSet(kyc, [{ id: 7, entry }]);
      expect(generic.columnHeaders.map((h) => h.columnName)).to.deep.equal(['client_id', 'employer', 'salary', 'dependants', 'verified', 'startDate', 'checkedAt']);
      expect(generic.data).to.deep.equal([{ row: [7, 'A', 1500.25, null, null, [2027, 1, 4], [2027, 1, 4, 9, 30, 0]] }]);
    });
  });
});
