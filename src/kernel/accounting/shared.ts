/** Helpers the accounting commands share: ids, texts and change maps. */

import { z } from 'zod';

/** An entity id: a positive integer. */
export const entityId = z.number().int().positive();

/** A trimmed text of 1..max characters. */
export const text = (max: number) => z.string().trim().min(1).max(max);

/** A BIGINT id from the database (node-postgres returns it as a string). */
export const idOf = (value: string | number): number => Number(value);

/** The `changes` of an update: each key of `next` whose value differs from `before`. */
export function changedFields<T extends Record<string, unknown>>(before: T, next: Partial<T>): Partial<T> {
  const changes: Partial<T> = {};
  for (const key of Object.keys(next) as Array<keyof T>) {
    if (next[key] === undefined) continue;
    if ((before[key] ?? null) !== (next[key] ?? null)) changes[key] = next[key];
  }
  return changes;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** A date in a command's input: `YYYY-MM-DD` (the API layer reads Fineract's dateFormat + locale into it). */
export const isoDate = z
  .string()
  .regex(ISO_DATE, { message: 'Expected a YYYY-MM-DD date' })
  .refine(isCalendarDate, { message: 'Not a calendar date' });
