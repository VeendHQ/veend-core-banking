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
