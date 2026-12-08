import { expect } from 'chai';
import { closePools, getPool, getReplicaPool, pingDatabase } from '../../../src/platform/db/pg.js';
import { closeSequelize, getSequelize } from '../../../src/platform/db/sequelize.js';
import { ensureTestDatabase } from '../helpers/db.js';

describe('platform/db connections', function () {
  before(async function () {
    await ensureTestDatabase();
  });

  after(async function () {
    await closeSequelize();
    await closePools();
  });

  it('answers a ping', async function () {
    expect(await pingDatabase()).to.equal(true);
  });

  it('returns NUMERIC as an exact string and DATE as YYYY-MM-DD (no float, no time-zone shift)', async function () {
    const { rows } = await getPool().query(
      "SELECT 1234567890123.123456::numeric(19,6) AS amount, DATE '2026-12-31' AS business_date"
    );
    expect(rows[0].amount).to.equal('1234567890123.123456');
    expect(rows[0].business_date).to.equal('2026-12-31');
  });

  it('falls back to the primary pool when no replica is configured', function () {
    expect(getReplicaPool()).to.equal(getPool());
  });

  it('connects Sequelize to PostgreSQL', async function () {
    const sequelize = getSequelize();
    expect(sequelize.getDialect()).to.equal('postgres');
    const [rows] = await sequelize.query('SELECT 0.1::numeric(19,6) + 0.2::numeric(19,6) AS total');
    expect((rows as Array<{ total: string }>)[0].total).to.equal('0.300000');
  });
});
