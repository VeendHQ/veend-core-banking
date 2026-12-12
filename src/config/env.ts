/**
 * Environment configuration validated with Zod.
 * Loads .env on first import; all keys have defaults for backward compatibility.
 */

import 'dotenv/config';
import { z } from 'zod';

const stringOrFalse = z.preprocess(
  (val) => (val === undefined || val === '' ? false : val),
  z.union([z.string(), z.literal(false)])
);

export const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().default(8080),
  /**
   * Proxies allowed to set the client address: no (default), yes (one hop), a hop count, or proxy
   * IPs/CIDRs (src/config/trust-proxy.ts). Never "trust everything": that lets callers spoof req.ip.
   */
  TRUST_PROXY: z.string().default('no'),
  BUGSNAG_KEY: stringOrFalse,
  SECURE_MODE: z.preprocess(
    (val) => (val === undefined || val === '' ? false : val === 'true' || val === 'yes'),
    z.union([z.boolean(), z.string()])
  ).default(false),
  SECRET: z.string().default('lakikihdgdfdjjjdgd67264664vdjhjdyncmxuei8336%%^#%gdvdhj????jjhdghduue'),
  MONGOLAB_URL: z.string().default('mongodb://127.0.0.1/snipe'),
  LOG_MONGOLAB_URL: z.string().default('mongodb://127.0.0.1/snipelogs'),
  NO_CACHE: z.string().default('yes'),
  FRONTEND_CACHE_EXPIRY: z.string().default('90'),
  BACKEND_CACHE_EXPIRY: z.string().default('90'),
  RATE_LIMIT: z.string().default('1800'),
  RATE_LIMIT_EXPIRY: z.string().default('3600000'),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379/1'),
  /** Separate Redis for Bull queue (default DB 2). Use same host with /2 or another instance to avoid cache blocking. */
  REDIS_QUEUE_URL: z.string().default('redis://127.0.0.1:6379/2'),
  LETSENCRYPT_VERIFICATION_URL: z.string().default('/.well-known/acme-challenge/xvArhQBSilF4V30dGUagNAZ96ASipB0b0ex0kXn0za8'),
  LETSENCRYPT_VERIFICATION_BODY: z.string().default('xvArhQBSilF4V30dGUagNAZ96ASipB0b0ex0kXn0za8._v6aFbaRYWeOmSebtlD-X4Ixf5tPsyULMsXM8HjsK-Q'),
  MAX_CONTENT_LENGTH: z.string().default('9999'),
  ENFORCE_SSL: z.string().default('no'),
  GIT_OAUTH_TOKEN: z.string().default(''),
  QUEUE_UI_USERNAME: z.string().default('admin'),
  QUEUE_UI_PASSWORD: z.string().default('password123/'),
  QUEUE_UI_PORT: z.coerce.number().default(3000),
  ENFORCE_USER_ID_APP_ID_DEVELOPER_ID: z.string().default('no'),
  API_DB_Key: z.string().default('MDg4NWM1NTA0ZTZlNTQ5MjAzNzA1ODBlOWVkNzI3MzdlNmYxZTcyMjVkOTA3N2JjYTBhZjA0YmM0N2U4NDZkNi8vLy8vLzQ1MDY='),
  SQL_USERNAME: z.string().default('root'),
  SQL_PASSWORD: z.preprocess(
    (v) => (v === undefined || v === '' ? null : v),
    z.union([z.string(), z.null()]).default('command')
  ),
  SQL_DATABASE: z.string().default('snipe'),
  SQL_HOST: z.string().default('127.0.0.1'),
  SQL_PORT: z.coerce.number().default(3306),
  SQL_DRIVER: z.enum(['mysql', 'sqlite', 'postgres', 'mssql']).default('mysql'),
  SQL_TIMEZONE: z.string().default('+01:00'),
  CLOCK_TIMEZONE: z.string().default('Africa/Lagos'),
  WORKER_CONCURRENCY: z.string().default('1'),
  LOGGLY_TOKEN: stringOrFalse,
  LOGGLY_SUBDOMAIN: stringOrFalse,
  LOGGLY_TAG: stringOrFalse,
  CLEANUP_FAILED_JOBS: z.string().default('yes'),
  /**
   * Enable MCP server and Streamable HTTP at /mcp/http. When false, MCP is still enabled in development
   * (NODE_ENV=development). Every /mcp route needs a platform-admin access token (G8; src/mcp/auth.ts).
   */
  ENABLE_MCP: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === 'yes'),
  /**
   * HMAC key that signs OAuth2 access tokens (HS256; BR-PLT-07). Required in production: the server
   * refuses to start without it. Elsewhere an ephemeral key is generated at start-up, so tokens die with
   * the process.
   */
  AUTH_TOKEN_SIGNING_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
  /** The key before the last rotation: tokens it signed stay valid until they expire (10 minutes). */
  AUTH_TOKEN_PREVIOUS_SIGNING_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
  /**
   * Master key for client PII (BVN, NIN): at least 32 characters, e.g. `openssl rand -hex 32`. Each tenant's
   * encryption and lookup-hash keys are derived from it (src/platform/pii/cipher.ts). Required in production;
   * elsewhere a fixed development key is used, so data written in development is not protected.
   * [A] In a deployment the secret manager or KMS provides it at start-up (security-tenancy §4).
   */
  PII_MASTER_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
  /** The master key before the last rotation, to read values encrypted under it until they are re-encrypted. */
  PII_PREVIOUS_MASTER_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),
  /** Failed client-secret checks allowed per IP per window before 429 (src/platform/iam/throttle.ts). */
  AUTH_FAILURE_LIMIT: z.coerce.number().int().positive().default(20),
  AUTH_FAILURE_WINDOW_MS: z.coerce.number().int().positive().default(300_000),
  /** argon2id checks running at once per process; more are refused with 429. */
  AUTH_MAX_CONCURRENT_VERIFICATIONS: z.coerce.number().int().positive().default(16),
  /** MCP server name (identifier in Cursor, /mcp/config, /mcp/info). */
  MCP_SERVER_NAME: z.string().default('express-api-framework-mcp'),

  /* ---- Fineract-Mod platform database (ADR-002: PostgreSQL only) ---- */
  /** Primary PostgreSQL connection string. */
  DATABASE_URL: z.string().default('postgres://localhost:5432/fineract_mod'),
  /** Optional read replica for reports and long reads (G14). Falls back to the primary when unset. */
  DATABASE_REPLICA_URL: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  DB_POOL_MAX: z.coerce.number().int().positive().default(20),
  DB_POOL_MIN: z.coerce.number().int().min(0).default(0),
  DB_POOL_IDLE_MS: z.coerce.number().int().positive().default(10000),
  DB_POOL_ACQUIRE_MS: z.coerce.number().int().positive().default(30000),
  /** Per-transaction limits (processing §1 R4, R5). COB and reports pass their own. */
  DB_LOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  /**
   * Run tenant transactions under the tenant's DB role (ADR-003). The migrator creates the roles (S6), so
   * this is on everywhere; turn it off only to debug a privilege problem locally.
   */
  /**
   * Prepare each transaction statement once per connection and reuse its plan (node-postgres named
   * statements): less parsing and planning on the database, measured with scripts/perf. Off by default:
   * PgBouncer in transaction mode carries prepared statements only from 1.21 with
   * `max_prepared_statements` set; turn it on with a direct connection or such a pooler.
   */
  DB_PREPARED_STATEMENTS: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === 'yes'),
  DB_ASSUME_TENANT_ROLE: z
    .string()
    .default('true')
    .transform((v) => v === 'true' || v === 'yes'),
  /**
   * Run the outbox dispatcher in the workers process (ADR-006, S9). Off until webhook delivery (P5)
   * consumes the outboxEvent queue; events wait safely in outbox_event meanwhile.
   */
  OUTBOX_DISPATCH_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === 'yes'),
  /** Prefix for cluster-wide role names, so two databases on one cluster never share a tenant role. */
  DB_ROLE_PREFIX: z.string().regex(/^[a-z][a-z0-9_]{0,15}$/).default('fm_'),
  /** Directory holding db/migrations/{platform,tenant}. Defaults to <repo>/db/migrations. */
  MIGRATIONS_DIR: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  /**
   * Deployment profile (ADR-011, S12; src/config/profiles.ts): which capabilities this deployment serves
   * and which process types it may run. `lender` (Veend lending tenants), `treasury` (Giro), `bank` (MFB).
   */
  DEPLOYMENT_PROFILE: z.enum(['lender', 'treasury', 'bank']).default('lender'),
  /** Port of the channel-api process (bank profile only). */
  CHANNEL_API_PORT: z.coerce.number().int().positive().default(8081),
  /**
   * Log output: `json` (one JSON object per line on stdout, for log shippers) or `pretty` (readable, local
   * development). Defaults to json everywhere except development and test.
   */
  LOG_FORMAT: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['json', 'pretty']).optional()),
  /** Log level (error, warn, info, debug). */
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'http', 'verbose', 'debug', 'silly']).default('info'),
  /** Mongo is optional for Fineract-Mod (G13). Only the legacy framework features (Trash, request logs, clock rows) use it. */
  MONGO_ENABLED: z
    .string()
    .default('false')
    .transform((v) => v === 'true' || v === 'yes')
});

export type Env = z.infer<typeof EnvSchema>;

/**
 * Parsed env. Used by config/index to build Config with NODE_ENV-specific overrides.
 */
export const env: Env = EnvSchema.parse(process.env);
