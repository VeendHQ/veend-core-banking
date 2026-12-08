/**
 * The Sequelize instance for Fineract-Mod (ADR-002): PostgreSQL only, created lazily.
 *
 * Rules (enforced by lint and review):
 * - Never call `.sync()`. Schemas change only through db/migrations (G1).
 * - NUMERIC columns come back as strings; repositories convert them to `Money` (S2).
 * - Queries inside a command join its transaction through the transaction context (S3).
 */

import debug from 'debug';
import { Sequelize } from 'sequelize';
import config from '../../config/index.js';
import { sequelizeNamespace } from '../tx/cls.js';

const debugLog = debug('sql');

let instance: Sequelize | null = null;

export function getSequelize(): Sequelize {
  if (!instance) {
    // Model calls inside withTenantTx join its transaction without passing it (S3, src/platform/tx).
    Sequelize.useCLS(sequelizeNamespace);
    instance = new Sequelize(config.database.url, {
      dialect: 'postgres',
      pool: {
        max: config.database.poolMax,
        min: config.database.poolMin,
        idle: config.database.poolIdleMs,
        acquire: config.database.poolAcquireMs
      },
      // Timestamps are stored as TIMESTAMPTZ and returned in UTC; business dates are DATE columns.
      timezone: '+00:00',
      logging: config.env === 'production' ? false : (msg: string) => debugLog(msg)
    });
  }
  return instance;
}

export async function closeSequelize(): Promise<void> {
  if (instance) {
    const closing = instance;
    instance = null;
    await closing.close();
  }
}
