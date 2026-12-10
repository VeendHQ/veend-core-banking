/**
 * User passwords (P1 `/users`; platform-core §3 "password policy").
 *
 * - **Never in a command.** The API layer checks the policy and hashes the password before the command
 *   bus sees the request, so the plaintext never reaches `command_log`, the maker-checker inbox or a log
 *   line; commands carry `passwordHash` only (src/api/fineract/users.ts). Audit and inbox views redact it
 *   (`redactSecrets`).
 * - **Hash.** argon2id with the OWASP baseline (19 MiB, t=2, p=1), as client secrets (./secrets.ts).
 * - **Salt.** A retry with the same `Idempotency-Key` must send the same command input, or the bus
 *   answers 409. So when the caller sends a key, the salt is derived from the tenant, username, caller
 *   and key (never from the password); without a key it is random. Salts need no secrecy, only
 *   uniqueness, which the key gives.
 * - **Policy** (Fineract's "strong" policy, lengthened): 12 to 100 characters, with a lower-case letter,
 *   an upper-case letter, a digit and a symbol, and not containing the username. Stricter than
 *   Fineract's default (1 to 50 characters) by decision (2026-12-10); the error code is Fineract's.
 */

import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';

const HASH_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
const SALT_BYTES = 16;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 100;
export const PASSWORD_POLICY_DESCRIPTION =
  `Password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters long and contain a lower-case letter, ` +
  'an upper-case letter, a digit and a symbol, and must not contain the username.';

/** Command fields that hold secrets: redacted wherever a command's input is shown (audits, inbox). */
export const SECRET_FIELDS: readonly string[] = ['passwordHash'];
export const REDACTED = '********';

export interface PasswordIssue {
  code: string;
  message: string;
}

/** Why a password breaks the policy, or undefined when it meets it. Codes are Fineract's [A version]. */
export function passwordPolicyIssue(password: string, username?: string): PasswordIssue | undefined {
  const fits =
    password.length >= PASSWORD_MIN_LENGTH &&
    password.length <= PASSWORD_MAX_LENGTH &&
    /[a-z]/.test(password) &&
    /[A-Z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9]/.test(password) &&
    !(username && username.length >= 3 && password.toLowerCase().includes(username.toLowerCase()));
  return fits ? undefined : { code: 'validation.msg.user.password.does.not.match.regexp', message: PASSWORD_POLICY_DESCRIPTION };
}

export interface SaltSource {
  tenantKey: string;
  username: string;
  /** The caller (`actorType:actorId`) and its Idempotency-Key, when it sent one. */
  caller: string;
  idempotencyKey?: string;
}

function saltFor(source: SaltSource): Buffer {
  if (!source.idempotencyKey) return randomBytes(SALT_BYTES);
  return createHash('sha256')
    .update(['fineract-mod/password-salt/v1', source.tenantKey, source.username.toLowerCase(), source.caller, source.idempotencyKey].join('\0'))
    .digest()
    .subarray(0, SALT_BYTES);
}

export function hashPassword(password: string, source: SaltSource): Promise<string> {
  return argon2.hash(password, { ...HASH_OPTIONS, salt: saltFor(source) });
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (password.length === 0 || password.length > PASSWORD_MAX_LENGTH) return false;
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

/** A copy of a command input with its secret fields replaced, for display. */
export function redactSecrets(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(redactSecrets);
  if (!input || typeof input !== 'object') return input;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    out[key] = SECRET_FIELDS.includes(key) && value !== null && value !== undefined ? REDACTED : redactSecrets(value);
  }
  return out;
}
