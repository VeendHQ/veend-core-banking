import mongoose from 'mongoose';
import config from '../../config/index.js';
import log from '../logger/index.js';

// Connect to DB
const mongooseConfig: mongoose.ConnectOptions = {};

if (config.env === 'production') {
  mongooseConfig.autoIndex = false;
}

// Mongo is optional (G13). When disabled, the connection object exists but never connects, so the
// legacy models that hang off it can still be imported.
const db = config.mongoEnabled
  ? mongoose.createConnection(config.logMongoURL, mongooseConfig)
  : mongoose.createConnection();

db.on('error', (err: Error) => {
  log.error(err);
});

db.once('open', () => {
  log.info('Log mongoDB database connection successful');
});

export default db;
export const _mongoose = mongoose;
