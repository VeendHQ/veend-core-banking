/**
 * SQL migration file format.
 *
 * A migration is one file, `NNNN_description.sql`, with an up section and an optional down section:
 *
 *   -- migrate:up
 *   CREATE TABLE ...;
 *
 *   -- migrate:down
 *   DROP TABLE ...;
 *
 * The up section is required. Down sections are for development only: production is forward-only
 * (data-architecture §1). The checksum covers the up section, so an applied migration that is later
 * edited is detected and refused.
 */

import crypto from 'node:crypto';

export interface ParsedMigration {
  up: string;
  down: string | null;
  checksum: string;
}

const UP = /^--\s*migrate:up\s*$/m;
const DOWN = /^--\s*migrate:down\s*$/m;

export function parseMigrationSql(source: string, fileName: string): ParsedMigration {
  const upMatch = UP.exec(source);
  if (!upMatch) {
    throw new Error(`Migration ${fileName} has no "-- migrate:up" marker`);
  }
  const afterUp = source.slice(upMatch.index + upMatch[0].length);
  const downMatch = DOWN.exec(afterUp);
  const up = (downMatch ? afterUp.slice(0, downMatch.index) : afterUp).trim();
  const down = downMatch ? afterUp.slice(downMatch.index + downMatch[0].length).trim() : null;
  if (up.length === 0) {
    throw new Error(`Migration ${fileName} has an empty up section`);
  }
  return {
    up,
    down: down && down.length > 0 ? down : null,
    checksum: crypto.createHash('sha256').update(up, 'utf8').digest('hex')
  };
}

/** File names sort lexically, so they must start with a zero-padded sequence number. */
export const MIGRATION_FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
