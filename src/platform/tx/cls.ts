/**
 * An AsyncLocalStorage-backed namespace for `Sequelize.useCLS()` (ADR-002 asks for cls-hooked; this
 * replaces it with the Node built-in).
 *
 * The contract Sequelize 6 relies on ([V] node_modules/sequelize/lib/sequelize.js `_clsRun`,
 * transaction.js `prepareEnvironment`/`_clearCls`, model.js):
 * - `run(fn)` calls `fn(context)` synchronously inside a fresh child context that inherits the
 *   parent's values;
 * - `set('transaction', t)` happens after an `await` inside that context and must be visible to every
 *   later continuation of it;
 * - every query without an explicit `transaction` option reads `get('transaction')`.
 * A Map per context, mutated in place, satisfies all three.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

type Store = Map<string, unknown>;

export class AlsNamespace {
  private readonly als = new AsyncLocalStorage<Store>();

  get(key: string): unknown {
    return this.als.getStore()?.get(key);
  }

  set<T>(key: string, value: T): T {
    this.als.getStore()?.set(key, value);
    return value;
  }

  run(fn: (context: Store) => unknown): Store {
    const context: Store = new Map(this.als.getStore() ?? []);
    this.als.run(context, () => fn(context));
    return context;
  }

  bind<F extends (...args: never[]) => unknown>(fn: F): F {
    return AsyncLocalStorage.bind(fn);
  }
}

export const sequelizeNamespace = new AlsNamespace();
