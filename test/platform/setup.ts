/**
 * Setup for the platform suite (npm run test:platform). Unlike test/setup.ts it needs only PostgreSQL:
 * no Redis flush, no Mongo. TEST_DATABASE_URL overrides the DATABASE_URL from .env.test.
 */

import { config as dotenvConfig } from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import '../loopback.js';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
dotenvConfig({ path: resolve(rootDir, '.env.test') });

process.env.NODE_ENV = 'test';
process.env.MONGO_ENABLED = 'false';
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
