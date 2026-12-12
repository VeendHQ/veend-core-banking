import { Config } from '../types/config.js';
import { env } from './env.js';

const isProduction = env.NODE_ENV === 'production';

/** G8: MCP is on when asked for (or in development), but never in production without an auth token. */
/** MCP runs when asked for (ENABLE_MCP), and by default in local development (G8). */
export function resolveMcpEnabled(o: { requested: boolean; nodeEnv: string }): boolean {
  return o.requested || o.nodeEnv === 'development';
}

const config: Config = {
  env: env.NODE_ENV,
  port: env.PORT,
  trustProxy: env.TRUST_PROXY,
  bugsnagKey: env.BUGSNAG_KEY,
  secureMode: env.SECURE_MODE,
  secret: env.SECRET,
  mongoURL: env.MONGOLAB_URL,
  logMongoURL: env.LOG_MONGOLAB_URL,
  noFrontendCaching: env.NO_CACHE,
  frontendCacheExpiry: env.FRONTEND_CACHE_EXPIRY,
  backendCacheExpiry: env.BACKEND_CACHE_EXPIRY,
  rateLimit: env.RATE_LIMIT,
  rateLimitExpiry: env.RATE_LIMIT_EXPIRY,
  redisURL: env.REDIS_URL,
  redisQueueURL: env.REDIS_QUEUE_URL,
  letsencryptSSLVerificationURL: env.LETSENCRYPT_VERIFICATION_URL,
  letsencryptSSLVerificationBody: env.LETSENCRYPT_VERIFICATION_BODY,
  maxContentLength: env.MAX_CONTENT_LENGTH,
  enforceSSL: env.ENFORCE_SSL,
  gitOAuthToken: env.GIT_OAUTH_TOKEN,
  queueUIUsername: env.QUEUE_UI_USERNAME,
  queueUIPassword: env.QUEUE_UI_PASSWORD,
  queueUIPort: env.QUEUE_UI_PORT,
  enforceUserIdAppIdDeveloperId: env.ENFORCE_USER_ID_APP_ID_DEVELOPER_ID,
  apiDBKey: env.API_DB_Key,
  SQLUsername: env.SQL_USERNAME,
  SQLPassword: isProduction && (process.env.SQL_PASSWORD === undefined || process.env.SQL_PASSWORD === '')
    ? null
    : (env.SQL_PASSWORD),
  SQLDatabase: env.SQL_DATABASE,
  SQLHost: env.SQL_HOST,
  SQLPort: env.SQL_PORT,
  SQLDriver: env.SQL_DRIVER,
  SQLTimezone: env.SQL_TIMEZONE,
  clockTimezone: env.CLOCK_TIMEZONE,
  workerConcurrency: env.WORKER_CONCURRENCY,
  outboxDispatchEnabled: env.OUTBOX_DISPATCH_ENABLED,
  logglyToken: env.LOGGLY_TOKEN,
  logglySubdomain: env.LOGGLY_SUBDOMAIN,
  logglyTag: env.LOGGLY_TAG,
  cleanUpFailedJobs: env.CLEANUP_FAILED_JOBS,
  enableMcp: resolveMcpEnabled({ requested: env.ENABLE_MCP === true, nodeEnv: env.NODE_ENV }),
  auth: {
    tokenSigningKey: env.AUTH_TOKEN_SIGNING_KEY,
    previousTokenSigningKey: env.AUTH_TOKEN_PREVIOUS_SIGNING_KEY,
    failureLimit: env.AUTH_FAILURE_LIMIT,
    failureWindowMs: env.AUTH_FAILURE_WINDOW_MS,
    maxConcurrentVerifications: env.AUTH_MAX_CONCURRENT_VERIFICATIONS
  },
  pii: {
    masterKey: env.PII_MASTER_KEY,
    previousMasterKey: env.PII_PREVIOUS_MASTER_KEY
  },
  mcpServerName: env.MCP_SERVER_NAME,
  database: {
    url: env.DATABASE_URL,
    replicaUrl: env.DATABASE_REPLICA_URL,
    poolMax: env.DB_POOL_MAX,
    poolMin: env.DB_POOL_MIN,
    poolIdleMs: env.DB_POOL_IDLE_MS,
    poolAcquireMs: env.DB_POOL_ACQUIRE_MS,
    lockTimeoutMs: env.DB_LOCK_TIMEOUT_MS,
    statementTimeoutMs: env.DB_STATEMENT_TIMEOUT_MS,
    preparedStatements: env.DB_PREPARED_STATEMENTS,
    assumeTenantRole: env.DB_ASSUME_TENANT_ROLE,
    rolePrefix: env.DB_ROLE_PREFIX,
    migrationsDir: env.MIGRATIONS_DIR
  },
  mongoEnabled: env.MONGO_ENABLED,
  profile: env.DEPLOYMENT_PROFILE,
  channelApiPort: env.CHANNEL_API_PORT,
  log: { format: env.LOG_FORMAT ?? (['development', 'test'].includes(env.NODE_ENV) ? 'pretty' : 'json'), level: env.LOG_LEVEL }
};

export default config;
