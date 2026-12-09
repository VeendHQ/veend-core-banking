/**
 * Canonical JSON and hashes for commands (ADR-005; BR-PLT-02, BR-PLT-06).
 *
 * `canonicalJson` gives one text per JSON value, whatever the key order: object keys sorted by UTF-16
 * code unit (as RFC 8785 does), no whitespace, numbers and strings as `JSON.stringify` writes them. It
 * follows `JSON.stringify`'s data model (`toJSON` is honoured, so Dates, Money and Decimals serialise as
 * they do in responses; `undefined` members are left out of objects) but refuses what JSON cannot carry
 * exactly: non-finite numbers, BigInts, functions, symbols and cycles. The same text goes into
 * `command_log.payload_canonical`, and its SHA-256 into `payload_hash` and idempotency request hashes.
 */

import { createHash } from 'node:crypto';

export class CanonicalJsonError extends TypeError {
  readonly name = 'CanonicalJsonError';
}

function hasToJSON(value: object): value is { toJSON(key: string): unknown } {
  return typeof (value as { toJSON?: unknown }).toJSON === 'function';
}

function write(value: unknown, key: string, path: string, seen: Set<object>): string | undefined {
  let v = value;
  if (v !== null && typeof v === 'object' && hasToJSON(v)) v = v.toJSON(key);
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return JSON.stringify(v);
    case 'number':
      if (!Number.isFinite(v)) throw new CanonicalJsonError(`${path} is ${String(v)}, which JSON cannot carry`);
      return JSON.stringify(v);
    case 'undefined':
      return undefined;
    case 'bigint':
    case 'function':
    case 'symbol':
      throw new CanonicalJsonError(`${path} is a ${typeof v}, which JSON cannot carry`);
    default:
      break;
  }
  if (v === null) return 'null';
  const obj = v as object;
  if (seen.has(obj)) throw new CanonicalJsonError(`${path} refers back to itself`);
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map((item, i) => write(item, String(i), `${path}[${i}]`, seen) ?? 'null').join(',')}]`;
    }
    const members: string[] = [];
    for (const k of Object.keys(obj).sort()) {
      const text = write((obj as Record<string, unknown>)[k], k, `${path}.${k}`, seen);
      if (text !== undefined) members.push(`${JSON.stringify(k)}:${text}`);
    }
    return `{${members.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

/** The canonical JSON text of `value`. A top-level `undefined` is written as `null`. */
export function canonicalJson(value: unknown): string {
  return write(value, '', '$', new Set()) ?? 'null';
}

/** Lower-case hex SHA-256 of the UTF-8 text. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** SHA-256 of the canonical JSON of `value`. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
