/**
 * Legacy framework SQL handle. Fineract-Mod is PostgreSQL only (ADR-002), so this now returns the
 * shared platform Sequelize instance; the old MySQL/MSSQL/SQLite settings (SQL_*) are no longer read.
 * New code imports from src/platform/db instead.
 */

import mongoose from 'mongoose';
import { Sequelize } from 'sequelize';
import { getSequelize } from '../../platform/db/sequelize.js';

const sequelize = getSequelize();

export default sequelize;
export const _sequelize = Sequelize;
export const _mongoose = mongoose;
