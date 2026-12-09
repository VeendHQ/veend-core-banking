/**
 * Root hooks for the full suite (.mocharc.json "require"). After the last test, close every connection
 * the framework opens on import (Bull queues, Redis, Mongo, PostgreSQL) so the process can exit on its
 * own. Modules are imported lazily so this file never opens a connection itself.
 */

async function settle(label: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (err) {
    console.warn(`test teardown: closing ${label} failed:`, err instanceof Error ? err.message : err);
  }
}

export const mochaHooks = {
  async afterAll(): Promise<void> {
    const { default: queues } = await import('../src/services/queue/bull.js');
    const { default: redis } = await import('../src/services/database/redis.js');
    const { default: mongo } = await import('../src/services/database/mongo.js');
    const { default: logMongo } = await import('../src/services/database/logMongo.js');
    const { closePools } = await import('../src/platform/db/pg.js');
    const { closeSequelize } = await import('../src/platform/db/sequelize.js');

    await Promise.all([
      ...Object.entries(queues as Record<string, { close: () => Promise<void> }>).map(([name, q]) =>
        settle(`queue ${name}`, () => q.close())
      ),
      settle('redis', async () => {
        if (!redis.isOpen) return;
        // QUIT waits for the server's reply, which a stalled connection never sends; then drop it.
        const quit = redis.quit().then(() => true, () => false);
        const quitInTime = await Promise.race([quit, new Promise<boolean>((r) => setTimeout(() => r(false), 2000).unref())]);
        if (!quitInTime && redis.isOpen) await redis.disconnect().catch(() => undefined);
      }),
      settle('mongo', () => mongo.close()),
      settle('log mongo', () => logMongo.close()),
      settle('postgres', async () => {
        await closeSequelize();
        await closePools();
      })
    ]);
  }
};
