import { expect } from 'chai';
import { Money } from '../../../src/platform/money/index.js';
import { amount, apiDecimal, commandProcessingResult, enumOption, fineractDate } from '../../../src/api/fineract/serializers.js';

describe('api/fineract: response representation', function () {
  it('returns business dates as [yyyy, m, d]', function () {
    expect(fineractDate('2026-10-28')).to.deep.equal([2026, 10, 28]);
    expect(fineractDate('2026-01-05')).to.deep.equal([2026, 1, 5]);
    expect(fineractDate(new Date(Date.UTC(2026, 9, 28, 23, 59)))).to.deep.equal([2026, 10, 28]);
    expect(fineractDate(null)).to.equal(undefined);
    expect(fineractDate(undefined)).to.equal(undefined);
    expect(() => fineractDate('28/10/2026')).to.throw(TypeError);
  });

  it('builds enum options', function () {
    expect(enumOption(300, 'loanStatusType.active', 'Active')).to.deep.equal({ id: 300, code: 'loanStatusType.active', value: 'Active' });
  });

  it('writes amounts as JSON numbers at currency scale, refusing unrounded ones', function () {
    expect(amount(Money.of('15500.00', 'NGN'))).to.equal(15500);
    expect(amount(Money.of('0.10', 'NGN'))).to.equal(0.1);
    expect(amount(null)).to.equal(undefined);
    expect(() => amount(Money.of('1.005', 'NGN'))).to.throw();
  });

  it('keeps only the ids that apply in CommandProcessingResult', function () {
    const result = commandProcessingResult({
      officeId: 1,
      clientId: 902,
      loanId: 48211,
      resourceId: 990122,
      savingsId: undefined,
      changes: { transactionAmount: '15500', locale: 'en' },
      resourceExternalId: 'REM-889912',
      ...({ internalOnly: 'dropped' } as object)
    });
    expect(result).to.deep.equal({
      officeId: 1,
      clientId: 902,
      loanId: 48211,
      resourceId: 990122,
      changes: { transactionAmount: '15500', locale: 'en' },
      resourceExternalId: 'REM-889912'
    });
    expect(JSON.stringify(result)).to.equal(
      '{"officeId":1,"clientId":902,"loanId":48211,"resourceId":990122,"changes":{"transactionAmount":"15500","locale":"en"},"resourceExternalId":"REM-889912"}'
    );
  });

  it('leaves out empty changes, as Fineract does', function () {
    expect(commandProcessingResult({ resourceId: 5, changes: {} })).to.deep.equal({ resourceId: 5 });
  });

  it('emits exact decimals (charge amounts, rates, caps) as JSON numbers, refusing what a double cannot carry', function () {
    expect(apiDecimal('2.5')).to.equal(2.5);
    expect(apiDecimal('100000.000000')).to.equal(100000);
    expect(apiDecimal('-0')).to.equal(0);
    expect(apiDecimal('1234567890.123456')).to.equal(1234567890.123456);
    // A full-width NUMERIC(19,6) has more digits than a double carries, as Money.toApiNumber refuses too.
    expect(() => apiDecimal('1234567890123.123456')).to.throw(RangeError);
    expect(() => apiDecimal('0.1000000000000000055511151231257827')).to.throw(RangeError);
    expect(() => apiDecimal('9007199254740993')).to.throw(RangeError);
  });
});
