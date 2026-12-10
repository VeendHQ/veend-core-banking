/** Helpers the Organisation commands share: ISO dates, ids and change maps. */

import { z } from 'zod';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * A date in a command's input: `YYYY-MM-DD`. The API layer reads Fineract's `dateFormat` + `locale`
 * strings into this form before the command runs (src/api/fineract/validation.ts).
 */
export const isoDate = z
  .string()
  .regex(ISO_DATE, { message: 'Expected a YYYY-MM-DD date' })
  .refine(isCalendarDate, { message: 'Not a calendar date' });

/** An entity id: a positive integer. */
export const entityId = z.number().int().positive();

/** A trimmed text of 1..max characters. */
export const text = (max: number) => z.string().trim().min(1).max(max);

/** The `changes` of an update: each key of `next` whose value differs from `before`. */
export function changedFields<T extends Record<string, unknown>>(before: T, next: Partial<T>): Partial<T> {
  const changes: Partial<T> = {};
  for (const key of Object.keys(next) as Array<keyof T>) {
    if (next[key] === undefined) continue;
    const a = before[key] ?? null;
    const b = next[key] ?? null;
    if (a !== b) changes[key] = next[key];
  }
  return changes;
}

/** Fineract adds `dateFormat` and `locale` to `changes` when a date changed; ours are ISO dates. */
export function withDateFormat(changes: Record<string, unknown>, dateKeys: readonly string[]): Record<string, unknown> {
  return dateKeys.some((k) => k in changes) ? { ...changes, dateFormat: 'yyyy-MM-dd', locale: 'en' } : changes;
}

/** A BIGINT id from the database (node-postgres returns it as a string). */
export const idOf = (value: string | number): number => Number(value);
