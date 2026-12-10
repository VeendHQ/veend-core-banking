/**
 * Organisation FR-ORG-06 / BR-ORG-04: due-date adjustment per policy, across month and year ends
 * (organisation §13), plus the recurrence rules and the currency seed's agreement with Money.
 * Pure: no database.
 */

import { expect } from 'chai';
import fc from 'fast-check';
import { readFileSync } from 'node:fs';
import {
  addDays,
  adjustDueDate,
  CalendarError,
  formatRecurrence,
  isWorkingDay,
  parseRecurrence,
  REPAYMENT_RESCHEDULE_TYPES as R,
  type Calendar,
  type CalendarHoliday,
  type RepaymentRescheduleType
} from '../../../../src/kernel/organisation/contract.js';
import { weekdayOf } from '../../../../src/kernel/organisation/calendar.js';
import { codeFromName } from '../../../../src/kernel/organisation/contract.js';
import { ISO_CURRENCIES, currencyOf } from '../../../../src/platform/money/index.js';

const weekdays = parseRecurrence('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,TU,WE,TH,FR');

function calendar(policy: RepaymentRescheduleType, holidays: CalendarHoliday[] = []): Calendar {
  return {
    workingDays: { days: weekdays, repaymentRescheduleType: policy, extendTermForDailyRepayments: false, extendTermForRepaymentsOnHolidays: false },
    holidays
  };
}

const newYear = (to: string, from = '2027-01-01', till = '2027-01-01'): CalendarHoliday => ({
  fromDate: from,
  toDate: till,
  reschedulingType: 2,
  repaymentsRescheduledTo: to
});

describe('kernel/organisation calendar (FR-ORG-06, BR-ORG-04)', function () {
  describe('dates and recurrence', function () {
    it('knows weekdays in UTC and adds days across month and year ends', function () {
      expect(weekdayOf('2027-01-01')).to.equal('FR');
      expect(weekdayOf('2027-01-03')).to.equal('SU');
      expect(addDays('2026-12-31', 1)).to.equal('2027-01-01');
      expect(addDays('2027-03-01', -1)).to.equal('2027-02-28');
      expect(addDays('2028-03-01', -1)).to.equal('2028-02-29');
      expect(() => addDays('2027-02-30', 1)).to.throw(CalendarError);
    });

    it('reads weekly working-day rules and writes them back canonically', function () {
      expect([...parseRecurrence('FREQ=WEEKLY;BYDAY=FR,MO')].sort()).to.deep.equal(['FR', 'MO']);
      expect(formatRecurrence(parseRecurrence('byday=su,mo;freq=weekly'))).to.equal('FREQ=WEEKLY;INTERVAL=1;BYDAY=MO,SU');
      for (const bad of ['FREQ=DAILY;BYDAY=MO', 'FREQ=WEEKLY', 'FREQ=WEEKLY;BYDAY=', 'FREQ=WEEKLY;BYDAY=XX', 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO',
        'FREQ=WEEKLY;BYDAY=MO,MO', 'FREQ=WEEKLY;COUNT=3;BYDAY=MO', 'nonsense']) {
        expect(() => parseRecurrence(bad), bad).to.throw(CalendarError);
      }
    });
  });

  describe('non-working days, per policy', function () {
    it('SAME_DAY leaves a weekend due date where it is', function () {
      expect(adjustDueDate('2027-01-02', calendar(R.SAME_DAY))).to.equal('2027-01-02');
    });

    it('MOVE_TO_NEXT_WORKING_DAY crosses a month end', function () {
      expect(adjustDueDate('2027-01-30', calendar(R.MOVE_TO_NEXT_WORKING_DAY))).to.equal('2027-02-01');
      expect(adjustDueDate('2027-02-28', calendar(R.MOVE_TO_NEXT_WORKING_DAY))).to.equal('2027-03-01');
    });

    it('MOVE_TO_PREVIOUS_WORKING_DAY crosses a month end', function () {
      expect(adjustDueDate('2027-05-01', calendar(R.MOVE_TO_PREVIOUS_WORKING_DAY))).to.equal('2027-04-30');
    });

    it('MOVE_TO_NEXT_REPAYMENT_DAY needs the next repayment date', function () {
      expect(adjustDueDate('2027-01-02', calendar(R.MOVE_TO_NEXT_REPAYMENT_DAY), { nextRepaymentDate: '2027-02-02' })).to.equal('2027-02-02');
      expect(() => adjustDueDate('2027-01-02', calendar(R.MOVE_TO_NEXT_REPAYMENT_DAY))).to.throw(CalendarError, /next repayment date/);
    });

    it('a working day is never moved, and the product policy overrides the tenant one', function () {
      expect(adjustDueDate('2027-01-04', calendar(R.MOVE_TO_NEXT_WORKING_DAY))).to.equal('2027-01-04');
      expect(adjustDueDate('2027-01-02', calendar(R.SAME_DAY), { policy: R.MOVE_TO_NEXT_WORKING_DAY })).to.equal('2027-01-04');
    });
  });

  describe('holidays', function () {
    it('moves a due date in a holiday to its reschedule date, across the year end', function () {
      expect(adjustDueDate('2027-01-01', calendar(R.SAME_DAY, [newYear('2026-12-31')]))).to.equal('2026-12-31');
    });

    it('moves to the next repayment date for reschedule type 1', function () {
      const h: CalendarHoliday = { fromDate: '2026-12-24', toDate: '2026-12-31', reschedulingType: 1 };
      expect(adjustDueDate('2026-12-28', calendar(R.SAME_DAY, [h]), { nextRepaymentDate: '2027-01-28' })).to.equal('2027-01-28');
    });

    it('keeps applying the rules until the date settles (holiday onto a weekend, then the next working day)', function () {
      expect(adjustDueDate('2027-01-01', calendar(R.MOVE_TO_NEXT_WORKING_DAY, [newYear('2027-01-02')]))).to.equal('2027-01-04');
      // Sunday back to Saturday, Friday is the holiday: on to its reschedule date across the year end.
      expect(adjustDueDate('2027-01-03', calendar(R.MOVE_TO_PREVIOUS_WORKING_DAY, [newYear('2026-12-31')]))).to.equal('2026-12-31');
    });

    it('reports a calendar that never settles instead of looping', function () {
      // The holiday sends Friday to Saturday; the policy sends Saturday back to Friday.
      expect(() => adjustDueDate('2027-01-01', calendar(R.MOVE_TO_PREVIOUS_WORKING_DAY, [newYear('2027-01-02')]))).to.throw(CalendarError, /does not settle/);
    });

    it('products can switch holidays or working days off', function () {
      const cal = calendar(R.MOVE_TO_NEXT_WORKING_DAY, [newYear('2026-12-31')]);
      expect(adjustDueDate('2027-01-01', cal, { applyHolidays: false })).to.equal('2027-01-01');
      expect(adjustDueDate('2027-01-02', cal, { applyWorkingDays: false })).to.equal('2027-01-02');
    });
  });

  it('property: next/previous working day lands on a working day at most two days away, on the right side', function () {
    const day = fc.integer({ min: 0, max: 3 * 366 }).map((n) => addDays('2026-01-01', n));
    fc.assert(
      fc.property(day, (due) => {
        const next = adjustDueDate(due, calendar(R.MOVE_TO_NEXT_WORKING_DAY));
        const prev = adjustDueDate(due, calendar(R.MOVE_TO_PREVIOUS_WORKING_DAY));
        const cal = calendar(R.SAME_DAY).workingDays;
        return (
          isWorkingDay(next, cal) && isWorkingDay(prev, cal) &&
          next >= due && next <= addDays(due, 2) &&
          prev <= due && prev >= addDays(due, -2)
        );
      })
    );
  });
});

describe('kernel/organisation reference data', function () {
  it('the currency seed in the kernel migration is exactly the ISO list Money knows', function () {
    const sql = readFileSync(new URL('../../../../db/migrations/capability/kernel/0002_organisation.sql', import.meta.url), 'utf8');
    const seeded = [...sql.matchAll(/^\s*\('([A-Z]{3})', '((?:[^']|'')*)', (\d), (NULL|'(?:[^']|'')*')\)[,;]$/gm)].map((m) => ({
      code: m[1],
      name: m[2].replace(/''/g, "'"),
      digitsAfterDecimal: Number(m[3]),
      ...(m[4] === 'NULL' ? {} : { displaySymbol: m[4].slice(1, -1).replace(/''/g, "'") })
    }));
    expect(seeded).to.deep.equal(ISO_CURRENCIES.map((c) => ({ ...c })));
    for (const c of ISO_CURRENCIES) expect(currencyOf(c.code).digitsAfterDecimal).to.equal(c.digitsAfterDecimal);
  });

  it('derives payment type codes from names', function () {
    expect(codeFromName('Bank Transfer')).to.equal('BANK_TRANSFER');
    expect(codeFromName('  e-Naira (CBN) ')).to.equal('E_NAIRA_CBN');
    expect(codeFromName('2Go')).to.equal('PT_2GO');
  });
});
