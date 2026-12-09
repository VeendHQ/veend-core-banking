/**
 * Test-only network isolation for supertest, imported by both suites' setup files.
 *
 * supertest starts a short-lived server per request with `listen(0)`, which binds the wildcard address,
 * and then connects to 127.0.0.1. On macOS another process (an editor helper, say) may already listen on
 * 127.0.0.1 at the same ephemeral port: the more specific binding wins and the request reaches that
 * process instead, seen as a stray 404 about once per few runs. Here supertest's servers listen on
 * 127.0.0.1 itself, so the OS only hands out ports free there; binding to a host is asynchronous, so
 * the request waits for `listening` before it is sent.
 *
 * Node 22's default agent also keeps connections alive, so a pooled socket to an earlier server on a
 * recycled port could answer for another app; fresh connections per request keep tests independent.
 */

import http from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';

http.globalAgent = new http.Agent({ keepAlive: false });

interface SupertestTest {
  url: string;
  _server?: http.Server;
  _listening?: Promise<unknown>;
  _path?: string;
  end(fn?: (...args: unknown[]) => void): SupertestTest;
}

const require = createRequire(import.meta.url);
const Test = (require('supertest/lib/test.js') as { prototype: SupertestTest & { serverAddress(app: http.Server, path: string): string } });
const proto = Test.prototype;
const originalServerAddress = proto.serverAddress;
const originalEnd = proto.end;

proto.serverAddress = function (this: SupertestTest, app: http.Server, path: string): string {
  if (app.address() || !(app instanceof http.Server)) return originalServerAddress.call(this, app, path);
  this._server = app.listen(0, '127.0.0.1');
  this._listening = once(app, 'listening');
  this._path = path;
  return `http://127.0.0.1:0${path}`;
};

proto.end = function (this: SupertestTest, fn?: (...args: unknown[]) => void): SupertestTest {
  const listening = this._listening;
  if (!listening) return originalEnd.call(this, fn);
  this._listening = undefined;
  listening.then(
    () => {
      const address = this._server!.address() as { port: number };
      this.url = `http://127.0.0.1:${address.port}${this._path}`;
      originalEnd.call(this, fn);
    },
    (err: unknown) => fn?.(err)
  );
  return this;
};
