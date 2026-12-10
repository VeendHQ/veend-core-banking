/**
 * Service clients: `platform.oauth_client` (platform-core §5, security-tenancy §1, BR-PLT-07).
 *
 * - A **tenant client** acts for one tenant. Its permissions are the roles it holds in that tenant's
 *   schema (`principal_role`, principal type SERVICE). It may also have a legacy Basic username for
 *   Fineract's `/authentication` and `Authorization: Basic`, which needs an IP allow-list.
 * - A **platform client** has no tenant and holds scopes only (PLATFORM_ADMIN). It never reaches tenant
 *   data.
 * - Secrets are shown once and stored as argon2id hashes; a rotation keeps the previous secret valid
 *   until `dropPreviousSecret` (two active secrets, BR-PLT-07).
 */

import { createHash } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { withPlatformTx, withTenantTx } from '../tx/index.js';
import { findTenant } from '../tenancy/registry.js';
import { generateSecret, hashSecret, verifySecret } from './secrets.js';
import { authThrottle } from './throttle.js';

export const CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const BASIC_USERNAME_PATTERN = /^[A-Za-z0-9._@-]{3,100}$/;
/** Scopes a platform client can hold. */
export const PLATFORM_SCOPES = ['PLATFORM_ADMIN'] as const;

export interface OAuthClient {
  readonly clientId: string;
  readonly tenantKey: string | null;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly legacyBasicUsername: string | null;
  readonly ipAllowlist: readonly string[] | null;
  readonly active: boolean;
}

interface ClientRow {
  client_id: string;
  tenant_key: string | null;
  name: string;
  secret_hashes: string[];
  scopes: string[];
  legacy_basic_username: string | null;
  ip_allowlist: string[] | null;
  active: boolean;
}

interface StoredClient extends OAuthClient {
  readonly secretHashes: readonly string[];
}

const COLUMNS = 'client_id, tenant_key, name, secret_hashes, scopes, legacy_basic_username, ip_allowlist::text[] AS ip_allowlist, active';

function toClient(row: ClientRow): StoredClient {
  return Object.freeze({
    clientId: row.client_id,
    tenantKey: row.tenant_key,
    name: row.name,
    scopes: Object.freeze([...row.scopes]),
    legacyBasicUsername: row.legacy_basic_username,
    ipAllowlist: row.ip_allowlist ? Object.freeze([...row.ip_allowlist]) : null,
    active: row.active,
    secretHashes: Object.freeze([...row.secret_hashes])
  });
}

function publicView(client: StoredClient): OAuthClient {
  return Object.freeze({
    clientId: client.clientId,
    tenantKey: client.tenantKey,
    name: client.name,
    scopes: client.scopes,
    legacyBasicUsername: client.legacyBasicUsername,
    ipAllowlist: client.ipAllowlist,
    active: client.active
  });
}

export class ClientInputError extends Error {
  readonly name = 'ClientInputError';
}

// ---------------------------------------------------------------------------------------------
// Lookups (cached briefly: a deactivation or rotation on another instance takes effect within the TTL)

const LOOKUP_TTL_MS = 30_000;
const lookupCache = new Map<string, { value: StoredClient | undefined; expires: number }>();

async function load(where: 'client_id' | 'legacy_basic_username', value: string): Promise<StoredClient | undefined> {
  const cacheKey = `${where}:${value}`;
  const hit = lookupCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.value;
  const rows = await withPlatformTx((tx) => tx.query<ClientRow>(`SELECT ${COLUMNS} FROM oauth_client WHERE ${where} = $1`, [value]));
  const client = rows[0] ? toClient(rows[0]) : undefined;
  if (lookupCache.size > 10_000) lookupCache.clear();
  lookupCache.set(cacheKey, { value: client, expires: Date.now() + LOOKUP_TTL_MS });
  return client;
}

export async function findClient(clientId: string): Promise<OAuthClient | undefined> {
  const client = CLIENT_ID_PATTERN.test(clientId) ? await load('client_id', clientId) : undefined;
  return client && publicView(client);
}

export async function listClients(): Promise<OAuthClient[]> {
  const rows = await withPlatformTx((tx) => tx.query<ClientRow>(`SELECT ${COLUMNS} FROM oauth_client ORDER BY client_id`));
  return rows.map((r) => publicView(toClient(r)));
}

/** Forget cached lookups and verifications (after a change made through this process). */
export function invalidateClientCaches(): void {
  lookupCache.clear();
  verified.clear();
}

// ---------------------------------------------------------------------------------------------
// Authentication

const VERIFIED_TTL_MS = 60_000;
/** sha256(client, secret) → expiry: Basic auth sends the secret on every request; argon2 runs once a minute. */
const verified = new Map<string, number>();
let dummyHash: Promise<string> | undefined;

function verifiedKey(clientId: string, secret: string): string {
  return createHash('sha256').update(clientId).update('\0').update(secret).digest('base64');
}

/** `::ffff:10.0.0.1` (IPv4 seen through an IPv6 socket) → `10.0.0.1`. */
export function normalizeIp(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return mapped ? mapped[1] : ip;
}

export function ipAllowed(ip: string | undefined, allowlist: readonly string[] | null): boolean {
  if (!allowlist) return true;
  if (!ip) return false;
  const address = normalizeIp(ip);
  const family = isIP(address);
  if (!family) return false;
  const list = new BlockList();
  for (const cidr of allowlist) {
    const [network, prefix] = cidr.split('/');
    const netFamily = isIP(network);
    if (!netFamily) continue;
    list.addSubnet(network, Number(prefix ?? (netFamily === 4 ? 32 : 128)), netFamily === 4 ? 'ipv4' : 'ipv6');
  }
  return list.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export interface ClientCredentials {
  /** OAuth2 client_id, or ... */
  clientId?: string;
  /** ... the legacy Basic username (Fineract compat). */
  basicUsername?: string;
  secret: string;
  ip?: string;
}

/**
 * The client these credentials prove, or undefined. Unknown clients, inactive ones and calls from outside
 * a client's IP allow-list cost the same argon2 work as a wrong secret, so response time does not reveal
 * which client ids exist or where they may call from. Every check that hashes goes through the throttle
 * (./throttle.ts), which throws AuthThrottledError (429) for an address over its failure budget.
 */
export async function authenticateClient(credentials: ClientCredentials): Promise<OAuthClient | undefined> {
  let client: StoredClient | undefined;
  if (credentials.basicUsername !== undefined) {
    if (BASIC_USERNAME_PATTERN.test(credentials.basicUsername)) client = await load('legacy_basic_username', credentials.basicUsername);
  } else if (credentials.clientId !== undefined && CLIENT_ID_PATTERN.test(credentials.clientId)) {
    client = await load('client_id', credentials.clientId);
  }

  if (!client || !client.active || !ipAllowed(credentials.ip, client.ipAllowlist)) {
    dummyHash ??= hashSecret(generateSecret());
    const dummy = await dummyHash;
    await authThrottle.verify(credentials.ip, async () => {
      await verifySecret(credentials.secret, [dummy]);
      return false;
    });
    return undefined;
  }

  const key = verifiedKey(client.clientId, credentials.secret);
  const until = verified.get(key);
  if (until && until > Date.now()) return publicView(client);
  const secretHashes = client.secretHashes;
  if (!(await authThrottle.verify(credentials.ip, () => verifySecret(credentials.secret, secretHashes)))) return undefined;
  if (verified.size > 10_000) verified.clear();
  verified.set(key, Date.now() + VERIFIED_TTL_MS);
  return publicView(client);
}

// ---------------------------------------------------------------------------------------------
// Administration (platform operators: `npm run client`)

export interface NewClient {
  clientId: string;
  name: string;
  /** Omit for a platform client. */
  tenantKey?: string;
  /** Platform clients: from PLATFORM_SCOPES. */
  scopes?: string[];
  /** Tenant clients: role names in the tenant (e.g. SERVICE_LENDING). */
  roles?: string[];
  basicUsername?: string;
  /** CIDRs; required with basicUsername. */
  ipAllowlist?: string[];
}

function validateNewClient(input: NewClient): void {
  if (!CLIENT_ID_PATTERN.test(input.clientId)) throw new ClientInputError(`client id must match ${CLIENT_ID_PATTERN.source}`);
  if (!input.name?.trim() || input.name.trim().length > 100) throw new ClientInputError('name is required (at most 100 characters)');
  const scopes = input.scopes ?? [];
  if (input.tenantKey === undefined) {
    if (scopes.length === 0) throw new ClientInputError('a platform client needs at least one scope');
    if (input.roles?.length) throw new ClientInputError('a platform client holds scopes, not tenant roles');
    if (input.basicUsername) throw new ClientInputError('Basic auth is for tenant clients only');
  }
  for (const scope of scopes) {
    if (!(PLATFORM_SCOPES as readonly string[]).includes(scope)) throw new ClientInputError(`unknown scope ${scope}`);
  }
  if (input.tenantKey !== undefined && scopes.length) throw new ClientInputError('tenant clients get permissions from roles, not scopes');
  if (input.basicUsername !== undefined) {
    if (!BASIC_USERNAME_PATTERN.test(input.basicUsername)) throw new ClientInputError(`Basic username must match ${BASIC_USERNAME_PATTERN.source}`);
    if (!input.ipAllowlist?.length) throw new ClientInputError('Basic auth needs an IP allow-list (--ip)');
  }
  for (const cidr of input.ipAllowlist ?? []) {
    const [network, prefix] = cidr.split('/');
    const family = isIP(network);
    const max = family === 4 ? 32 : 128;
    if (!family || (prefix !== undefined && !(Number.isInteger(Number(prefix)) && Number(prefix) >= 0 && Number(prefix) <= max))) {
      throw new ClientInputError(`invalid CIDR ${cidr}`);
    }
  }
}

/** Create a client; returns its secret, which is not stored and cannot be shown again. */
export async function createClient(input: NewClient): Promise<{ client: OAuthClient; secret: string }> {
  validateNewClient(input);
  if (input.tenantKey !== undefined) {
    const tenant = await findTenant(input.tenantKey);
    if (!tenant || tenant.status === 'CLOSED' || tenant.status === 'PROVISIONING') {
      throw new ClientInputError(`tenant ${input.tenantKey} does not exist or is not provisioned`);
    }
  }
  const secret = generateSecret();
  const hash = await hashSecret(secret);
  const [row] = await withPlatformTx((tx) =>
    tx.query<ClientRow>(
      `INSERT INTO oauth_client (client_id, tenant_key, name, secret_hashes, scopes, legacy_basic_username, ip_allowlist)
       VALUES ($1, $2, $3, ARRAY[$4], $5::text[], $6, $7::cidr[])
       RETURNING ${COLUMNS}`,
      [input.clientId, input.tenantKey ?? null, input.name.trim(), hash, input.scopes ?? [], input.basicUsername ?? null, input.ipAllowlist ?? null]
    )
  );
  if (input.tenantKey !== undefined && input.roles?.length) {
    try {
      await assignRoles(input.clientId, input.roles);
    } catch (err) {
      await withPlatformTx((tx) => tx.execute('DELETE FROM oauth_client WHERE client_id = $1', [input.clientId]));
      throw err;
    }
  }
  invalidateClientCaches();
  return { client: publicView(toClient(row)), secret };
}

async function stored(clientId: string): Promise<StoredClient> {
  const rows = await withPlatformTx((tx) => tx.query<ClientRow>(`SELECT ${COLUMNS} FROM oauth_client WHERE client_id = $1`, [clientId]));
  if (!rows[0]) throw new ClientInputError(`no client ${clientId}`);
  return toClient(rows[0]);
}

/** Give a tenant client roles (by name) in its tenant. Idempotent. */
export async function assignRoles(clientId: string, roles: string[]): Promise<void> {
  const client = await stored(clientId);
  if (!client.tenantKey) throw new ClientInputError('a platform client holds scopes, not tenant roles');
  await withTenantTx(client.tenantKey, async (tx) => {
    const found = await tx.query<{ id: string; name: string }>('SELECT id, name FROM role WHERE name = ANY($1::text[])', [roles]);
    const missing = roles.filter((r) => !found.some((f) => f.name === r));
    if (missing.length) throw new ClientInputError(`no role ${missing.join(', ')} in tenant ${client.tenantKey}`);
    for (const role of found) {
      await tx.execute(
        "INSERT INTO principal_role (principal_type, principal_id, role_id) VALUES ('SERVICE', $1, $2) ON CONFLICT DO NOTHING",
        [clientId, role.id]
      );
    }
  });
  invalidateClientCaches();
}

/** Start a rotation: a new secret, with the current one still valid until dropPreviousSecret. */
export async function rotateSecret(clientId: string): Promise<string> {
  const client = await stored(clientId);
  const secret = generateSecret();
  const hashes = [await hashSecret(secret), client.secretHashes[0]];
  await withPlatformTx((tx) =>
    tx.execute('UPDATE oauth_client SET secret_hashes = $2::text[], updated_at = now() WHERE client_id = $1', [clientId, hashes])
  );
  invalidateClientCaches();
  return secret;
}

/** Finish a rotation: only the newest secret stays valid. */
export async function dropPreviousSecret(clientId: string): Promise<void> {
  await withPlatformTx((tx) =>
    tx.execute('UPDATE oauth_client SET secret_hashes = secret_hashes[1:1], updated_at = now() WHERE client_id = $1', [clientId])
  );
  invalidateClientCaches();
}

export async function setClientActive(clientId: string, active: boolean): Promise<void> {
  const count = await withPlatformTx((tx) =>
    tx.execute('UPDATE oauth_client SET active = $2, updated_at = now() WHERE client_id = $1', [clientId, active])
  );
  if (!count) throw new ClientInputError(`no client ${clientId}`);
  invalidateClientCaches();
}
