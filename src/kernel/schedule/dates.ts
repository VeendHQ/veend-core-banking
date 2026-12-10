/**
 * Calendar dates as java.time.LocalDate computes them, for the schedule engine (BR-SCH-02, BR-SCH-07).
 *
 * Dates are ISO `YYYY-MM-DD` strings, computed in UTC so nothing depends on the server's timezone.
 * - `plusMonths` / `plusYears` clamp to the end of a shorter month, as LocalDate does (Jan 31 + 1 month
 *   = Feb 28 or 29).
 * - `monthsBetween` / `weeksBetween` count whole units, as `ChronoUnit.MONTHS/WEEKS.between` do.
 * - `adjustToSeedDay` is Fineract's `CalendarUtils.adjustDate`: for monthly schedules whose seed day is
 *   after the 28th, a date on or after the 28th moves to the seed day, or the month's last day.
 */

export type Frequency = 'DAYS' | 'WEEKS' | 'MONTHS';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class DateError extends Error {
  readonly name = 'DateError';
}

interface Ymd {
  y: number;
  m: number;
  d: number;
}

function parse(date: string): Ymd {
  const match = ISO_DATE.exec(date);
  if (!match) throw new DateError(`"${date}" is not a YYYY-MM-DD date`);
  const ymd = { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
  if (ymd.m < 1 || ymd.m > 12 || ymd.d < 1 || ymd.d > lengthOfMonth(ymd.y, ymd.m)) throw new DateError(`"${date}" is not a calendar date`);
  return ymd;
}

function format({ y, m, d }: Ymd): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function epochDay(date: string): number {
  const { y, m, d } = parse(date);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

export function lengthOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function dayOfMonth(date: string): number {
  return parse(date).d;
}

export function plusDays(date: string, days: number): string {
  return new Date((epochDay(date) + days) * 86_400_000).toISOString().slice(0, 10);
}

export function plusWeeks(date: string, weeks: number): string {
  return plusDays(date, weeks * 7);
}

export function plusMonths(date: string, months: number): string {
  const { y, m, d } = parse(date);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = total - ny * 12 + 1;
  return format({ y: ny, m: nm, d: Math.min(d, lengthOfMonth(ny, nm)) });
}

export function plusYears(date: string, years: number): string {
  return plusMonths(date, years * 12);
}

/** `date` plus `count` units of `frequency`. */
export function plus(date: string, frequency: Frequency, count: number): string {
  switch (frequency) {
    case 'DAYS':
      return plusDays(date, count);
    case 'WEEKS':
      return plusWeeks(date, count);
    case 'MONTHS':
      return plusMonths(date, count);
  }
}

/** Days from `start` to `end` (negative when `end` is earlier), as ChronoUnit.DAYS.between. */
export function daysBetween(start: string, end: string): number {
  return epochDay(end) - epochDay(start);
}

/** Whole weeks from `start` to `end`, as ChronoUnit.WEEKS.between (truncated towards zero). */
export function weeksBetween(start: string, end: string): number {
  return Math.trunc(daysBetween(start, end) / 7);
}

/** Whole months from `start` to `end`, as LocalDate.until(end, MONTHS). */
export function monthsBetween(start: string, end: string): number {
  const s = parse(start);
  const e = parse(end);
  let months = e.y * 12 + e.m - (s.y * 12 + s.m);
  const days = e.d - s.d;
  if (months > 0 && days < 0) months--;
  else if (months < 0 && days > 0) months++;
  return months;
}

/** Fineract `CalendarUtils.adjustDate` (monthly seed-day alignment); other frequencies are unchanged. */
export function adjustToSeedDay(date: string, seedDate: string, frequency: Frequency): string {
  if (frequency !== 'MONTHS') return date;
  const seedDay = dayOfMonth(seedDate);
  const { y, m, d } = parse(date);
  if (seedDay > 28 && d >= 28) return format({ y, m, d: Math.min(lengthOfMonth(y, m), seedDay) });
  return date;
}

export function isBefore(a: string, b: string): boolean {
  return daysBetween(b, a) < 0;
}

export function isAfter(a: string, b: string): boolean {
  return daysBetween(b, a) > 0;
}

/** Throws unless `date` is a valid ISO calendar date. */
export function assertDate(date: string): string {
  parse(date);
  return date;
}
