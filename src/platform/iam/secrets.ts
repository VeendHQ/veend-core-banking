/**
 * Client secrets (BR-PLT-07): random, shown once, stored only as argon2id hashes.
 *
 * Parameters follow the OWASP password-storage baseline for argon2id (19 MiB, t=2, p=1). Secrets are
 * 256-bit random values, so the hash mostly guards a leaked table, and the modest cost keeps token
 * requests fast. Hashes carry their parameters, so raising them later only affects new secrets.
 */

import { randomBytes } from 'node:crypto';
import argon2 from 'argon2';

export const SECRET_PREFIX = 'fmcs_';
const HASH_OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

/** A new client secret: `fmcs_` + 43 base64url characters (32 random bytes). */
export function generateSecret(): string {
  return SECRET_PREFIX + randomBytes(32).toString('base64url');
}

export function hashSecret(secret: string): Promise<string> {
  return argon2.hash(secret, HASH_OPTIONS);
}

/** True when `secret` matches one of `hashes` (a client has two during a rotation). */
export async function verifySecret(secret: string, hashes: readonly string[]): Promise<boolean> {
  // Bound the work an unauthenticated caller can cause.
  if (secret.length === 0 || secret.length > 256) return false;
  for (const hash of hashes) {
    try {
      if (await argon2.verify(hash, secret)) return true;
    } catch {
      // A malformed stored hash never matches.
    }
  }
  return false;
}
