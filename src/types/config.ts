/**
 * Configuration type definitions
 */

export interface Config {
  env: string;
  port: number;
  trustProxy: string;
  bugsnagKey: string | false;
  secureMode: string | boolean;
  secret: string;
  mongoURL: string;
  logMongoURL: string;
  noFrontendCaching: string;
  frontendCacheExpiry: string;
  backendCacheExpiry: string;
  rateLimit: string;
  rateLimitExpiry: string;
  redisURL: string;
  /** Redis URL for Bull queue (default DB 2). Separate from cache to avoid blocking. */
  redisQueueURL: string;
  letsencryptSSLVerificationURL: string;
  letsencryptSSLVerificationBody: string;
  maxContentLength: string;
  enforceSSL: string;
  gitOAuthToken: string;
  queueUIUsername: string;
  queueUIPassword: string;
  queueUIPort: number;
  enforceUserIdAppIdDeveloperId: string;
  apiDBKey: string;
  SQLUsername: string;
  SQLPassword: string | null;
  SQLDatabase: string;
  SQLHost: string;
  SQLPort: number;
  SQLDriver: 'mysql' | 'sqlite' | 'postgres' | 'mssql';
  SQLTimezone: string;
  clockTimezone: string;
  workerConcurrency: string;
  /** Run the outbox dispatcher in the workers process (S9). */
  outboxDispatchEnabled: boolean;
  logglyToken: string | false;
  logglySubdomain: string | false;
  logglyTag: string | false;
  cleanUpFailedJobs: string;
  /** Enable MCP server and /mcp/http transport (also enabled when env is development). Every /mcp route needs a platform-admin token (G8). */
  enableMcp: boolean;
  /** OAuth2 access-token signing keys (S7). */
  auth: {
    tokenSigningKey?: string;
    previousTokenSigningKey?: string;
    /** Failed secret checks allowed per IP per window before 429 (G0 review; src/platform/iam/throttle.ts). */
    failureLimit: number;
    failureWindowMs: number;
    /** Secret checks (argon2id) running at once per process. */
    maxConcurrentVerifications: number;
  };
  /** Client PII encryption (Clients FR-CLI-02; src/platform/pii/cipher.ts). */
  pii: {
    masterKey?: string;
    previousMasterKey?: string;
  };
  /** MCP server name (used in Cursor/config and /mcp/info). Set via MCP_SERVER_NAME. */
  mcpServerName: string;
  /** Fineract-Mod PostgreSQL settings (ADR-002, G14). */
  database: DatabaseConfig;
  /** Mongo is optional (G13); legacy framework features only. */
  mongoEnabled: boolean;
  /** Deployment profile name (S12, src/config/profiles.ts). */
  profile: 'lender' | 'treasury' | 'bank';
  /** Port of the channel-api process (bank profile). */
  channelApiPort: number;
  /** Log output format and level (S12). */
  log: { format: 'json' | 'pretty'; level: string };
}

export interface DatabaseConfig {
  url: string;
  replicaUrl?: string;
  poolMax: number;
  poolMin: number;
  poolIdleMs: number;
  poolAcquireMs: number;
  lockTimeoutMs: number;
  statementTimeoutMs: number;
  preparedStatements: boolean;
  assumeTenantRole: boolean;
  rolePrefix: string;
  migrationsDir?: string;
}

export type Environment = 'development' | 'production' | 'test';
