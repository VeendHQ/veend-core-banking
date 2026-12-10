/**
 * Redaction for logs and request logs (N11; security-tenancy.md "Logging"; operations.md "Logs").
 *
 * - Secrets (passwords, tokens, keys, authorization and cookie headers) and personal data (BVN, NIN,
 *   account and card numbers, phone, email, date of birth, names, address lines) are replaced by
 *   `[REDACTED]`, at any depth, matched on the key name.
 * - A validation error that names a sensitive field (`{ path: 'password', value: '...' }`) has its
 *   `value` redacted too.
 * - Objects that are not plain data (sockets, requests, documents) are summarised, never walked, so a
 *   log line cannot dump a whole HTTP request or a database document.
 *
 * This is a backstop. The rule is still: no request or response bodies at info level, and none at all
 * on the Fineract API.
 */

export const REDACTED = '[REDACTED]';

const MAX_DEPTH = 8;
const MAX_ARRAY = 50;

/** Normalised key names (lower case, letters and digits only) that are always sensitive. */
const SENSITIVE_KEYS = new Set([
  // secrets
  'authorization',
  'proxyauthorization',
  'cookie',
  'setcookie',
  'apikey',
  'xapikey',
  'pin',
  'otp',
  'cvv',
  'cvc',
  'securedata',
  'truth',
  'xtag',
  // identity numbers and financial identifiers
  'bvn',
  'nin',
  'ssn',
  'pan',
  'cardno',
  'cardnumber',
  'accountno',
  'accountnumber',
  'bankaccountnumber',
  'iban',
  // contact and personal details
  'phone',
  'phoneno',
  'phonenumber',
  'mobile',
  'mobileno',
  'mobilenumber',
  'msisdn',
  'email',
  'emailaddress',
  'dob',
  'dateofbirth',
  'firstname',
  'middlename',
  'lastname',
  'fullname',
  'displayname',
  'maidenname',
  // free-text search (`/search?query=` carries phone numbers and names; Clients C1)
  'query'
]);

/** Endings that make a key sensitive (`newPassword`, `clientSecret`, `refreshToken`, `clientBvn`). */
const SENSITIVE_SUFFIXES = ['password', 'passwd', 'secret', 'token', 'apikey', 'privatekey', 'bvn', 'accountnumber', 'cardnumber', 'email'];

/** Beginnings that make a key sensitive (`addressLine1`). */
const SENSITIVE_PREFIXES = ['addressline'];

function normalise(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const k = normalise(key);
  if (k === '') return false;
  return SENSITIVE_KEYS.has(k) || SENSITIVE_SUFFIXES.some((s) => k.endsWith(s)) || SENSITIVE_PREFIXES.some((p) => k.startsWith(p));
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The field a validation error refers to, if it names one (express-validator `path`/`param`, zod `path`). */
function namedField(obj: Record<string, unknown>): string | undefined {
  const field = obj.path ?? obj.param ?? obj.field;
  if (typeof field === 'string') return field.split('.').pop();
  if (Array.isArray(field) && field.length > 0) return String(field[field.length - 1]);
  return undefined;
}

function walk(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' ? '[Function]' : value;
  }
  if (seen.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';

  if (value instanceof Date) return value;
  if (Buffer.isBuffer(value)) return `[Buffer ${value.length} bytes]`;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY).map((item) => walk(item, depth + 1, seen));
      if (value.length > MAX_ARRAY) items.push(`[${value.length - MAX_ARRAY} more]`);
      return items;
    }

    if (value instanceof Error) {
      const out: Record<string, unknown> = { name: value.name, message: value.message, stack: value.stack };
      for (const [k, v] of Object.entries(value)) {
        out[k] = isSensitiveKey(k) ? REDACTED : walk(v, depth + 1, seen);
      }
      return out;
    }

    if (!isPlainObject(value)) {
      // Documents, ObjectIds and axios errors offer a plain form; anything else is only named.
      const toJSON = (value as { toJSON?: () => unknown }).toJSON;
      if (typeof toJSON === 'function') {
        const plain = toJSON.call(value);
        return plain !== null && typeof plain === 'object' ? walk(plain, depth, seen) : plain;
      }
      return `[${value.constructor?.name ?? 'Object'}]`;
    }

    const obj = value as Record<string, unknown>;
    const field = namedField(obj);
    const hideValue = field !== undefined && isSensitiveKey(field);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (isSensitiveKey(k) || (hideValue && k === 'value')) {
        out[k] = REDACTED;
      } else {
        out[k] = walk(v, depth + 1, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** A redacted copy of `value`. Strings, numbers and other scalars come back unchanged. */
export function redact<T>(value: T): T {
  return walk(value, 0, new WeakSet()) as T;
}

/** Redact query-string values whose names are sensitive (`?password=x&name=y` -> `?password=[REDACTED]&name=y`). */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return url;
  const base = url.slice(0, q);
  const [query, hash] = url.slice(q + 1).split('#', 2);
  const parts = query.split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return pair;
    let name = pair.slice(0, eq);
    try {
      name = decodeURIComponent(name.replace(/\+/g, ' '));
    } catch {
      // keep the raw name
    }
    // `card[number]` or `user.password`: judge the last segment.
    const last = name.split(/[[\].]/).filter(Boolean).pop() ?? name;
    return isSensitiveKey(last) ? `${pair.slice(0, eq)}=${encodeURIComponent(REDACTED)}` : pair;
  });
  return `${base}?${parts.join('&')}${hash !== undefined ? `#${hash}` : ''}`;
}

/** What a request log may keep of a body: nothing on the Fineract API, a redacted copy elsewhere. */
export function loggableBody(body: unknown, fineract: boolean): unknown {
  if (fineract) return undefined;
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body.length === 0 ? undefined : `[text ${body.length} chars]`;
  if (Buffer.isBuffer(body)) return body.length === 0 ? undefined : `[Buffer ${body.length} bytes]`;
  if (typeof body === 'object' && Object.keys(body).length === 0) return undefined;
  return redact(body);
}
