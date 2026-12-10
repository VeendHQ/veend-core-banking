/**
 * Client PII protection (Clients FR-CLI-02; security-tenancy §4: "BVN and NIN encrypted (AES-256-GCM) plus
 * HMAC hash for lookup").
 *
 * - Keys: one master key (PII_MASTER_KEY). Each tenant gets its own encryption key and its own hash key,
 *   derived with HKDF-SHA256, so a value from one tenant cannot be read or matched with another tenant's
 *   keys. [A] In a deployment the master key comes from the secret manager / KMS at start-up; envelope
 *   encryption with KMS-wrapped data keys replaces the derivation when the KMS is chosen.
 * - Sealing is deterministic: the IV is an HMAC of the value, so the same value seals to the same bytes
 *   (it only reveals equality, which the lookup hash reveals anyway). That keeps a command's input stable,
 *   so an idempotent retry carrying a BVN matches the first request, and no plaintext ever enters a
 *   command's input, the command log, the maker-checker inbox or a log line.
 * - The associated data binds a sealed value to its tenant and field: it cannot be moved to another
 *   tenant, or from `bvn` to `nin`.
 * - Rotation: a sealed value names its master key by fingerprint. PII_PREVIOUS_MASTER_KEY still opens
 *   values sealed under it, and lookups try both keys' hashes until a re-encryption job (not built) has
 *   moved every value to the current key.
 *
 * Format of a sealed value: 0x01 | key fingerprint (4 bytes) | IV (12) | GCM tag (16) | ciphertext.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';
import config from '../../config/index.js';

export type PiiField = 'bvn' | 'nin';

export class PiiError extends Error {
  readonly name = 'PiiError';
}

/** Used only outside production when no key is configured; data sealed with it is not protected. */
const DEVELOPMENT_KEY = 'fineract-mod development PII master key: never use in production';
const FORMAT = 0x01;
const SALT = Buffer.from('fineract-mod/pii/v1');
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + 4 + IV_BYTES + TAG_BYTES;

/** Fails in production when no master key is configured ("boot fails if a required secret is missing"). */
export function assertPiiKeyConfigured(): void {
  if (config.env === 'production' && !config.pii.masterKey) {
    throw new PiiError('PII_MASTER_KEY is required in production (at least 32 characters)');
  }
}

interface MasterKey {
  readonly material: Buffer;
  readonly fingerprint: Buffer;
}

function masterKey(secret: string): MasterKey {
  const material = Buffer.from(secret, 'utf8');
  return { material, fingerprint: createHash('sha256').update(material).digest().subarray(0, 4) };
}

function masterKeys(): { current: MasterKey; previous?: MasterKey } {
  assertPiiKeyConfigured();
  return {
    current: masterKey(config.pii.masterKey ?? DEVELOPMENT_KEY),
    ...(config.pii.previousMasterKey ? { previous: masterKey(config.pii.previousMasterKey) } : {})
  };
}

function derive(master: MasterKey, purpose: 'enc' | 'hash', tenantKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', master.material, SALT, `${purpose}:${tenantKey}`, 32));
}

function aad(tenantKey: string, field: PiiField): Buffer {
  return Buffer.from(`${tenantKey}\0${field}`, 'utf8');
}

/** The value as it is hashed and sealed: digits only for the identity numbers. */
export function normalisePii(field: PiiField, value: string): string {
  void field;
  return value.replace(/\D/g, '');
}

function hashWith(master: MasterKey, tenantKey: string, field: PiiField, value: string): string {
  return createHmac('sha256', derive(master, 'hash', tenantKey)).update(`${field}\0${normalisePii(field, value)}`).digest('hex');
}

/** The lookup hash of a value under the current key (64 hex characters). */
export function piiHash(tenantKey: string, field: PiiField, value: string): string {
  return hashWith(masterKeys().current, tenantKey, field, value);
}

/** The hashes to look a value up by: the current key's first, then the previous key's during a rotation. */
export function piiLookupHashes(tenantKey: string, field: PiiField, value: string): string[] {
  const keys = masterKeys();
  return [keys.current, ...(keys.previous ? [keys.previous] : [])].map((k) => hashWith(k, tenantKey, field, value));
}

/** A sealed value with its lookup hash, as commands receive it (never the plaintext). */
export interface SealedPii {
  /** Base64 of the sealed bytes. */
  readonly sealed: string;
  readonly hash: string;
}

export function sealPii(tenantKey: string, field: PiiField, value: string): SealedPii {
  const master = masterKeys().current;
  const plain = normalisePii(field, value);
  const key = derive(master, 'enc', tenantKey);
  const iv = createHmac('sha256', key).update(`${field}\0${plain}`).digest().subarray(0, IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(tenantKey, field));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const sealed = Buffer.concat([Buffer.from([FORMAT]), master.fingerprint, iv, cipher.getAuthTag(), body]);
  return { sealed: sealed.toString('base64'), hash: hashWith(master, tenantKey, field, plain) };
}

export function openPii(tenantKey: string, field: PiiField, sealed: Buffer | string): string {
  const bytes = typeof sealed === 'string' ? Buffer.from(sealed, 'base64') : sealed;
  if (bytes.length <= HEADER_BYTES || bytes[0] !== FORMAT) throw new PiiError('Not a sealed PII value');
  const fingerprint = bytes.subarray(1, 5);
  const keys = masterKeys();
  const master = [keys.current, keys.previous].find((k) => k && k.fingerprint.equals(fingerprint));
  if (!master) throw new PiiError('The key that sealed this value is not configured');
  const iv = bytes.subarray(5, 5 + IV_BYTES);
  const tag = bytes.subarray(5 + IV_BYTES, HEADER_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', derive(master, 'enc', tenantKey), iv);
  decipher.setAAD(aad(tenantKey, field));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(bytes.subarray(HEADER_BYTES)), decipher.final()]).toString('utf8');
  } catch {
    throw new PiiError('The sealed value does not open with this tenant and field');
  }
}

/** True when the value is sealed under the current key (false: due for re-encryption). */
export function sealedUnderCurrentKey(sealed: Buffer | string): boolean {
  const bytes = typeof sealed === 'string' ? Buffer.from(sealed, 'base64') : sealed;
  return bytes.length > 5 && bytes.subarray(1, 5).equals(masterKeys().current.fingerprint);
}
