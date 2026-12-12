/**
 * S3 acceptance (roadmap P0 "Transactions"): nested repo calls join the transaction; a lock timeout
 * returns 409. Plus the session settings, CLS join for Sequelize models, tenant isolation and errors.
 */

import { expect } from 'chai';
import { DataTypes, type ModelStatic, type Model } from 'sequelize';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migrateAll } from '../../../src/platform/db/migrator.js';
import { closeSequelize, getSequelize } from '../../../src/platform/db/sequelize.js';
import { roleForTenant } from '../../../src/platform/tenancy/tenant-key.js';
import {
  TxConflictError,
  TxTimeoutError,
  TxUsageError,
  currentTenantKey,
  requireTx,
  translateDbError,
  withPlatformTx,
  withTenantTx,
  type TxHandle
} from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const balanceOf = async (tenant: string, id: number): Promise<string | undefined> => {
  const { rows } = await getPool().query(`SELECT balance FROM t_${tenant}.account WHERE id = $1`, [id]);
  return rows[0]?.balance;
};

/** A "repository" that opens its own transaction scope; inside a command it must join the open one. */
function insertAccount(tenant: string, id: number, balance: string): Promise<number> {
  return withTenantTx(tenant, (tx) => tx.execute('INSERT INTO account (id, balance) VALUES ($1, $2)', [id, balance]));
}

describe('platform/tx withTenantTx', function () {
  let Account: ModelStatic<Model>;

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migrateAll({ tenants: ['alpha', 'beta'] });
    Account = getSequelize().define(
      'account',
      { id: { type: DataTypes.BIGINT, primaryKey: true }, balance: { type: DataTypes.DECIMAL(19, 6), allowNull: false } },
      { tableName: 'account', timestamps: false }
    );
  });

  beforeEach(async function () {
    for (const t of ['alpha', 'beta']) {
      await getPool().query(`DROP TABLE IF EXISTS t_${t}.account`);
      await getPool().query(`CREATE TABLE t_${t}.account (id BIGINT PRIMARY KEY, balance NUMERIC(19,6) NOT NULL)`);
      await getPool().query(`INSERT INTO t_${t}.account (id, balance) VALUES (1, '100.000000'), (2, '200.000000')`);
    }
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it('runs READ COMMITTED by default and the isolation level asked for', async function () {
    const level = (options: { isolationLevel?: 'SERIALIZABLE' } = {}) =>
      withTenantTx({ tenant: 'alpha', ...options }, async (tx) => (await tx.query<{ level: string }>('SELECT current_setting($1) AS level', ['transaction_isolation']))[0]!.level);
    expect(await level()).to.equal('read committed');
    expect(await level({ isolationLevel: 'SERIALIZABLE' })).to.equal('serializable');
  });

  it('reuses a read marked reuse until the transaction writes or locks (QueryOptions.reuse)', async function () {
    const read = (tx: TxHandle, lock = false) =>
      tx.query<{ balance: string }>(`SELECT balance FROM account WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [1], { reuse: true });
    const outside = (balance: string) => getPool().query('UPDATE t_alpha.account SET balance = $1 WHERE id = 1', [balance]);
    const seen = await withTenantTx('alpha', async (tx) => {
      const first = (await read(tx))[0]!.balance;
      (await read(tx))[0]!.balance = 'changed'; // rows are copies: this must not reach the next read
      await outside('150.000000');
      const reused = (await read(tx))[0]!.balance; // remembered: the committed change is not re-read
      await tx.query('SELECT 1 AS other', []); // a plain read of something else keeps it
      const stillReused = (await read(tx))[0]!.balance;
      const locked = (await read(tx, true))[0]!.balance; // a locking read forgets the others and reads fresh
      return { first, reused, stillReused, locked };
    });
    expect(seen).to.deep.equal({ first: '100.000000', reused: '100.000000', stillReused: '100.000000', locked: '150.000000' });
  });

  it('forgets reusable reads on any write in the transaction', async function () {
    const seen = await withTenantTx('alpha', async (tx) => {
      const read = async () => (await tx.query<{ balance: string }>('SELECT balance FROM account WHERE id = $1', [2], { reuse: true }))[0]!.balance;
      const before = await read();
      await tx.execute('UPDATE account SET balance = balance + 1 WHERE id = 2');
      const afterExecute = await read();
      await tx.query('UPDATE account SET balance = balance + 1 WHERE id = 2 RETURNING id');
      const afterQueryWrite = await read();
      return [before, afterExecute, afterQueryWrite];
    });
    expect(seen).to.deep.equal(['200.000000', '201.000000', '202.000000']);
  });

  it('scopes search_path, lock_timeout and statement_timeout to the transaction', async function () {
    const settings = await withTenantTx('alpha', async (tx) => {
      const [row] = await tx.query<{ search_path: string; lock_timeout: string; statement_timeout: string }>(
        "SELECT current_setting('search_path') AS search_path, current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout"
      );
      return row;
    });
    expect(settings.search_path).to.equal('t_alpha, platform');
    expect(settings.lock_timeout).to.equal('3s');
    expect(settings.statement_timeout).to.equal('10s');

    const [after] = (await getSequelize().query("SELECT current_setting('search_path') AS search_path", { raw: true }))[0] as Array<{
      search_path: string;
    }>;
    expect(after.search_path).to.not.contain('t_alpha');
  });

  it('commits on success and rolls back everything on error', async function () {
    await withTenantTx('alpha', (tx) => tx.execute("UPDATE account SET balance = balance + 50 WHERE id = 1"));
    expect(await balanceOf('alpha', 1)).to.equal('150.000000');

    const err = await rejection(
      withTenantTx('alpha', async (tx) => {
        await tx.execute("UPDATE account SET balance = balance + 50 WHERE id = 1");
        await tx.execute("INSERT INTO account (id, balance) VALUES (3, '1')");
        throw new Error('handler failed');
      })
    );
    expect(err.message).to.equal('handler failed');
    expect(await balanceOf('alpha', 1)).to.equal('150.000000');
    expect(await balanceOf('alpha', 3)).to.equal(undefined);
  });

  it('joins nested repository calls into the open transaction', async function () {
    const err = await rejection(
      withTenantTx('alpha', async (outer) => {
        const [{ txid: outerTxid }] = await outer.query<{ txid: string }>('SELECT txid_current()::text AS txid');
        await insertAccount('alpha', 10, '5');
        const innerTxid = await withTenantTx('alpha', async (inner) => {
          const [{ txid }] = await inner.query<{ txid: string }>('SELECT txid_current()::text AS txid');
          return txid;
        });
        expect(innerTxid).to.equal(outerTxid);
        // The outer scope sees the uncommitted row the nested call wrote...
        const rows = await outer.query('SELECT id FROM account WHERE id = 10');
        expect(rows).to.have.length(1);
        throw new Error('roll back');
      })
    );
    expect(err.message).to.equal('roll back');
    // ...and the rollback removes it.
    expect(await balanceOf('alpha', 10)).to.equal(undefined);
  });

  it('joins Sequelize model calls without passing the transaction (CLS)', async function () {
    await rejection(
      withTenantTx('alpha', async () => {
        await Account.create({ id: 20, balance: '7.500000' });
        const found = await Account.findByPk(20);
        expect(found?.get('balance')).to.equal('7.500000');
        throw new Error('roll back');
      })
    );
    expect(await balanceOf('alpha', 20)).to.equal(undefined);

    // Outside a tenant transaction there is no tenant on the search_path, so model calls fail closed.
    expect((await rejection(Account.findByPk(1))).message).to.match(/relation "account" does not exist/);

    await withTenantTx('beta', () => Account.create({ id: 21, balance: '1.000000' }));
    expect(await balanceOf('beta', 21)).to.equal('1.000000');
    expect(await balanceOf('alpha', 21)).to.equal(undefined);
  });

  it('keeps concurrent transactions of different tenants apart', async function () {
    const [a, b] = await Promise.all(
      ['alpha', 'beta'].map((t) =>
        withTenantTx(t, async (tx) => {
          await new Promise((r) => setTimeout(r, 20));
          const [row] = await tx.query<{ schema: string }>('SELECT current_schema() AS schema');
          return { key: currentTenantKey(), schema: row.schema };
        })
      )
    );
    expect(a).to.deep.equal({ key: 'alpha', schema: 't_alpha' });
    expect(b).to.deep.equal({ key: 'beta', schema: 't_beta' });
  });

  it('refuses another tenant or the platform inside an open tenant transaction', async function () {
    const cross = await rejection(withTenantTx('alpha', () => withTenantTx('beta', async () => 1)));
    expect(cross).to.be.instanceOf(TxUsageError);
    const platform = await rejection(withTenantTx('alpha', () => withPlatformTx(async () => 1)));
    expect(platform).to.be.instanceOf(TxUsageError);
  });

  it('rejects invalid tenant keys before opening a transaction', async function () {
    expect(await rejection(withTenantTx('Robert"; DROP', async () => 1))).to.be.instanceOf(TxUsageError);
  });

  it('turns a lock timeout into a retryable 409 TxConflictError', async function () {
    const locked = deferred();
    const release = deferred();
    const holder = withTenantTx('alpha', async (tx) => {
      await tx.lockForUpdate('account', [1]);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;

    const started = Date.now();
    const err = await rejection(
      withTenantTx({ tenant: 'alpha', lockTimeoutMs: 200 }, (tx) => tx.lockForUpdate('account', [2, 1]))
    );
    release.resolve();
    await holder;

    expect(err).to.be.instanceOf(TxConflictError);
    const conflict = err as TxConflictError;
    expect(conflict.httpStatus).to.equal(409);
    expect(conflict.retryable).to.equal(true);
    expect(conflict.reason).to.equal('LOCK_TIMEOUT');
    expect(Date.now() - started).to.be.lessThan(2000);
  });

  it('fails fast with NOWAIT', async function () {
    const locked = deferred();
    const release = deferred();
    const holder = withTenantTx('alpha', async (tx) => {
      await tx.lockForUpdate('account', [1]);
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const err = await rejection(withTenantTx('alpha', (tx) => tx.lockForUpdate('account', [1], { nowait: true })));
    release.resolve();
    await holder;
    expect(err).to.be.instanceOf(TxConflictError);
  });

  it('turns a statement timeout into TxTimeoutError', async function () {
    const err = await rejection(withTenantTx({ tenant: 'alpha', statementTimeoutMs: 100 }, (tx) => tx.query('SELECT pg_sleep(2)')));
    expect(err).to.be.instanceOf(TxTimeoutError);
  });

  it('locks rows in ascending id order and ignores duplicates', async function () {
    const rows = await withTenantTx('alpha', (tx) => tx.lockForUpdate<{ id: string }>('account', [2, '1', 2n, 99]));
    expect(rows.map((r) => r.id)).to.deep.equal(['1', '2']);
  });

  it('holds advisory locks until the transaction ends', async function () {
    const taken = deferred();
    const release = deferred();
    const holder = withTenantTx('alpha', async (tx) => {
      await tx.advisoryLock('idem:client-1:key-1');
      taken.resolve();
      await release.promise;
    });
    await taken.promise;
    expect(await withTenantTx('alpha', (tx) => tx.tryAdvisoryLock('idem:client-1:key-1'))).to.equal(false);
    release.resolve();
    await holder;
    expect(await withTenantTx('alpha', (tx) => tx.tryAdvisoryLock('idem:client-1:key-1'))).to.equal(true);
  });

  it('refuses a TxHandle used after its transaction finished', async function () {
    let leaked: TxHandle | undefined;
    await withTenantTx('alpha', async (tx) => {
      leaked = tx;
    });
    expect(await rejection(leaked!.query('SELECT 1'))).to.be.instanceOf(TxUsageError);
  });

  it('exposes the context only inside the transaction', async function () {
    expect(currentTenantKey()).to.equal(undefined);
    expect(() => requireTx()).to.throw(TxUsageError);
    await withTenantTx('beta', async () => {
      expect(currentTenantKey()).to.equal('beta');
      expect(requireTx().schema).to.equal('t_beta');
    });
  });

  it('counts affected rows for INSERT, UPDATE and DELETE alike', async function () {
    const counts = await withTenantTx('alpha', async (tx) => [
      await tx.execute("INSERT INTO account (id, balance) SELECT g, '1' FROM generate_series(10, 12) g"),
      await tx.execute("UPDATE account SET balance = '2' WHERE id >= 10"),
      await tx.execute('DELETE FROM account WHERE id = 10')
    ]);
    expect(counts).to.deep.equal([3, 3, 1]);
  });

  it('opens platform transactions on the platform schema', async function () {
    const path = await withPlatformTx(async (tx) => {
      const [row] = await tx.query<{ p: string }>("SELECT current_setting('search_path') AS p");
      return row.p;
    });
    expect(path).to.equal('platform');
  });

  describe('under tenant DB roles (ADR-003; roles created by the migrator, S6)', function () {
    it("can read its own schema but not another tenant's", async function () {
      const own = await withTenantTx({ tenant: 'alpha', assumeRole: true }, async (tx) => {
        const [row] = await tx.query<{ role: string }>('SELECT current_user AS role');
        expect(row.role).to.equal(roleForTenant('alpha'));
        return tx.query('SELECT id FROM account');
      });
      expect(own).to.have.length(2);

      const err = await rejection(
        withTenantTx({ tenant: 'alpha', assumeRole: true }, (tx) => tx.query('SELECT id FROM t_beta.account'))
      );
      expect(err.message).to.match(/permission denied/);
    });
  });
});

describe('platform/tx translateDbError', function () {
  it('maps SQLSTATEs from node-postgres and Sequelize errors', function () {
    const pgError = Object.assign(new Error('deadlock'), { code: '40P01' });
    const sequelizeError = Object.assign(new Error('wrapped'), { original: { code: '40001' } });
    expect((translateDbError(pgError) as TxConflictError).reason).to.equal('DEADLOCK');
    expect((translateDbError(sequelizeError) as TxConflictError).reason).to.equal('SERIALIZATION_FAILURE');
    const other = new Error('unique violation');
    expect(translateDbError(Object.assign(other, { code: '23505' }))).to.equal(other);
  });
});
