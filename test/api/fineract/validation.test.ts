import { expect } from 'chai';
import fc from 'fast-check';
import { z } from 'zod';
import { FineractApiError } from '../../../src/api/fineract/errors.js';
import {
  FineractRequest,
  fromZodError,
  parseDateWithFormat,
  parseDecimalWithLocale,
  parseLocale
} from '../../../src/api/fineract/validation.js';

function caught(fn: () => void): FineractApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof FineractApiError) return err;
    throw err;
  }
  throw new Error('expected a FineractApiError');
}

describe('api/fineract: request reading', function () {
  describe('locale', function () {
    it('accepts Fineract locale strings', function () {
      expect(parseLocale('en')).to.deep.include({ ok: true, tag: 'en' });
      expect(parseLocale('en_GB')).to.deep.include({ ok: true, tag: 'en-GB' });
      expect(parseLocale('fr')).to.deep.include({ ok: true, tag: 'fr' });
    });

    it('refuses blank, unknown language and unknown country with Fineract codes', function () {
      const blank = parseLocale('  ');
      expect(blank.ok).to.equal(false);
      if (!blank.ok) {
        expect(blank.error).to.deep.include({
          userMessageGlobalisationCode: 'validation.msg.invalid.locale.format',
          defaultUserMessage: 'The parameter `locale` is invalid. It cannot be blank.',
          parameterName: 'locale'
        });
      }
      const lang = parseLocale('xx');
      if (!lang.ok) expect(lang.error.defaultUserMessage).to.equal('The parameter `locale` has an invalid language value xx .');
      expect(lang.ok).to.equal(false);
      const country = parseLocale('en_QQ');
      if (!country.ok) expect(country.error.defaultUserMessage).to.equal('The parameter `locale` has an invalid country value QQ .');
      expect(country.ok).to.equal(false);
    });
  });

  describe('dates', function () {
    const cases: Array<[string, string, string, string]> = [
      ['28 October 2026', 'dd MMMM yyyy', 'en', '2026-10-28'],
      ['28 october 2026', 'dd MMMM yyyy', 'en', '2026-10-28'],
      ['1 March 2026', 'dd MMMM yyyy', 'en', '2026-03-01'],
      ['28 Oct 2026', 'dd MMM yyyy', 'en', '2026-10-28'],
      ['28-10-2026', 'dd-MM-yyyy', 'en', '2026-10-28'],
      ['2026-10-28', 'yyyy-MM-dd', 'en', '2026-10-28'],
      ['10/28/26', 'MM/dd/yy', 'en', '2026-10-28'],
      ['28 octobre 2026', 'dd MMMM yyyy', 'fr', '2026-10-28'],
      ['29 February 2028', 'dd MMMM yyyy', 'en', '2028-02-29'],
      ['28 of October 2026', "dd 'of' MMMM yyyy", 'en', '2026-10-28'],
      ["28 o'clock", "dd 'o'''clock", 'en', ''],
      ['Wednesday, 28 October 2026', 'EEEE, dd MMMM yyyy', 'en', '2026-10-28']
    ];
    for (const [value, format, locale, expected] of cases) {
      it(`reads "${value}" with "${format}" (${locale})`, function () {
        const out = parseDateWithFormat(value, format, locale);
        expect(out).to.equal(expected === '' ? undefined : expected);
      });
    }

    it('refuses impossible dates and mismatched text', function () {
      expect(parseDateWithFormat('30 February 2026', 'dd MMMM yyyy', 'en')).to.equal(undefined);
      expect(parseDateWithFormat('32-01-2026', 'dd-MM-yyyy', 'en')).to.equal(undefined);
      expect(parseDateWithFormat('2026-13-01', 'yyyy-MM-dd', 'en')).to.equal(undefined);
      expect(parseDateWithFormat('28 Octobre 2026', 'dd MMMM yyyy', 'en')).to.equal(undefined);
      expect(parseDateWithFormat('28 October 2026', 'dd-MM-yyyy', 'en')).to.equal(undefined);
    });

    it('round-trips every real date through yyyy-MM-dd and dd MMMM yyyy', function () {
      fc.assert(
        fc.property(fc.date({ min: new Date(Date.UTC(1900, 0, 1)), max: new Date(Date.UTC(2199, 11, 31)), noInvalidDate: true }), (d) => {
          const iso = d.toISOString().slice(0, 10);
          const long = new Intl.DateTimeFormat('en', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
          const [month, day, year] = long.replace(',', '').split(' ');
          return (
            parseDateWithFormat(iso, 'yyyy-MM-dd', 'en') === iso && parseDateWithFormat(`${day} ${month} ${year}`, 'dd MMMM yyyy', 'en') === iso
          );
        }),
        { numRuns: 300 }
      );
    });
  });

  describe('decimals', function () {
    it('reads locale-formatted numbers', function () {
      expect(parseDecimalWithLocale('15,500.50', 'en')).to.equal('15500.50');
      expect(parseDecimalWithLocale('15500', 'en')).to.equal('15500');
      expect(parseDecimalWithLocale('15.500,50', 'de')).to.equal('15500.50');
      expect(parseDecimalWithLocale('15 500,50', 'fr')).to.equal('15500.50');
      expect(parseDecimalWithLocale('15 500,50', 'fr')).to.equal('15500.50');
      expect(parseDecimalWithLocale('-3.25', 'en')).to.equal('-3.25');
    });

    it('refuses text that is not a number in that locale', function () {
      expect(parseDecimalWithLocale('15.500,50', 'en')).to.equal(undefined);
      expect(parseDecimalWithLocale('12.5', 'fr')).to.equal(undefined);
      expect(parseDecimalWithLocale('abc', 'en')).to.equal(undefined);
      expect(parseDecimalWithLocale('1e5', 'en')).to.equal(undefined);
    });
  });

  describe('FineractRequest', function () {
    it('reads dates and amounts with the body dateFormat and locale', function () {
      const req = new FineractRequest({ dateFormat: 'dd MMMM yyyy', locale: 'en', transactionDate: '28 October 2026', transactionAmount: '15,500.00' });
      expect(req.date('transactionDate')).to.equal('2026-10-28');
      expect(req.decimal('transactionAmount')).to.equal('15500.00');
      expect(req.hasErrors).to.equal(false);
    });

    it('takes JSON numbers as they are', function () {
      const req = new FineractRequest({ transactionAmount: 15500.5 });
      expect(req.decimal('transactionAmount')).to.equal('15500.5');
      expect(req.hasErrors).to.equal(false);
    });

    it('collects every problem and throws one Fineract 400', function () {
      const req = new FineractRequest({ transactionDate: '28 October 2026', transactionAmount: 'lots', firstname: ' ' });
      req.date('transactionDate');
      req.decimal('transactionAmount');
      req.parameter('client', 'firstname').notBlank();
      req.parameter('client', 'officeId', 0).integerGreaterThanZero();
      const err = caught(() => req.throwIfErrors());
      expect(err.status).to.equal(400);
      expect(err.body.userMessageGlobalisationCode).to.equal('validation.msg.validation.errors.exist');
      expect(err.body.errors?.map((e) => e.userMessageGlobalisationCode)).to.deep.equal([
        'validation.msg.missing.dateFormat.parameter',
        'validation.msg.missing.locale.parameter',
        'validation.msg.client.firstname.cannot.be.blank',
        'validation.msg.client.officeId.not.greater.than.zero'
      ]);
      expect(err.body.errors?.[0].defaultUserMessage).to.equal(
        'The parameter `transactionDate` requires a `dateFormat` parameter to be passed with it.'
      );
    });

    it('reports an unparseable date with the Fineract message', function () {
      const req = new FineractRequest({ dateFormat: 'dd MMMM yyyy', locale: 'en', submittedOnDate: '2026-10-28' });
      expect(req.date('submittedOnDate')).to.equal(undefined);
      const err = caught(() => req.throwIfErrors());
      expect(err.body.errors?.[0]).to.deep.include({
        userMessageGlobalisationCode: 'validation.msg.invalid.dateFormat.format',
        defaultUserMessage: 'The parameter `submittedOnDate` is invalid based on the dateFormat: `dd MMMM yyyy` and locale: `en` provided:',
        parameterName: 'submittedOnDate'
      });
    });

    it('reports an unparseable decimal with the Fineract message', function () {
      const req = new FineractRequest({ locale: 'en', principal: '1.000,00' });
      expect(req.decimal('principal')).to.equal(undefined);
      const err = caught(() => req.throwIfErrors());
      expect(err.body.errors?.[0]).to.deep.include({
        userMessageGlobalisationCode: 'validation.msg.invalid.decimal.format',
        defaultUserMessage: 'The parameter `principal` has value: 1.000,00 which is invalid decimal value for provided locale of [en].'
      });
    });

    it('applies DataValidatorBuilder rules with Fineract codes and messages', function () {
      const req = new FineractRequest({});
      req.parameter('loan', 'externalId', 'x'.repeat(101)).notExceedingLengthOf(100);
      req.parameter('loan', 'principal', 0).positiveAmount();
      req.parameter('loan', 'fee', -1).zeroOrPositiveAmount();
      req.parameter('loan', 'loanType', 'group').isOneOfTheseValues('individual', 'jlg');
      req.parameter('loan', 'productId').notNull();
      const err = caught(() => req.throwIfErrors());
      expect(err.body.errors?.map((e) => [e.userMessageGlobalisationCode, e.defaultUserMessage])).to.deep.equal([
        ['validation.msg.loan.externalId.exceeds.max.length', 'The parameter `externalId` exceeds max length of 100.'],
        ['validation.msg.loan.principal.not.greater.than.zero', 'The parameter `principal` must be greater than 0.'],
        ['validation.msg.loan.fee.not.zero.or.greater', 'The parameter `fee` must be greater than or equal to 0.'],
        ['validation.msg.loan.loanType.is.not.one.of.expected.enumerations', 'The parameter `loanType` must be one of [ individual, jlg ] .'],
        ['validation.msg.loan.productId.cannot.be.blank', 'The parameter `productId` is mandatory.']
      ]);
    });
  });

  describe('zod issues', function () {
    it('map to Fineract codes for the resource', function () {
      const schema = z.object({
        firstname: z.string().min(1).max(5),
        officeId: z.number().int().positive(),
        legalForm: z.enum(['PERSON', 'ENTITY']),
        charges: z.array(z.object({ amount: z.number().nonnegative() }))
      });
      const result = schema.safeParse({ firstname: 'Adaeze', legalForm: 'TRUST', charges: [{ amount: -1 }] });
      expect(result.success).to.equal(false);
      if (result.success) return;
      const errors = fromZodError('client', result.error);
      expect(errors.map((e) => [e.parameterName, e.userMessageGlobalisationCode])).to.deep.equal([
        ['firstname', 'validation.msg.client.firstname.exceeds.max.length'],
        ['officeId', 'validation.msg.client.officeId.cannot.be.blank'],
        ['legalForm', 'validation.msg.client.legalForm.is.not.one.of.expected.enumerations'],
        ['charges[0][amount]', 'validation.msg.client.charges.amount.not.zero.or.greater']
      ]);
    });
  });
});
