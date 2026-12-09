/**
 * G8 (ADR-008, amendments 2026-12-09): MCP is hidden when off and needs a platform administrator's
 * access token (open without credentials only in local development and tests). Write tools exist only for generated models (marked `_mcpWritable`), never for the
 * request logs or Trash; deletes are backed up to Trash first; operator fields are refused.
 */

import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
chai.use(chaiAsPromised);
import express from 'express';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createModelsMCPServer } from '../../src/mcp/servers/models/index.js';
import {
  listModelTools,
  registerModelTools,
  MAX_CREATE_MANY,
  type ModelToolDeps
} from '../../src/mcp/servers/models/tools.js';
import type { TrashJobData } from '../../src/types/queue.js';
import {
  getModelListResource,
  getModelRecordResource,
  getModelSearchResource
} from '../../src/mcp/servers/models/resources.js';
import { anonymousMcpAllowed, createMcpAuth, type McpAuthPolicy } from '../../src/mcp/auth.js';
import { resolveMcpEnabled } from '../../src/config/index.js';
import type { Principal } from '../../src/platform/iam/principal.js';

const TOKEN = 'admin.token.sig';
const TENANT_TOKEN = 'tenant.token.sig';

/** Stand-in for token verification (covered with real tokens in test/platform/iam). */
async function fakeVerify(token: string): Promise<Principal | undefined> {
  if (token === TOKEN) return { tenantKey: null, actorType: 'PLATFORM', actorId: 'ops', permissions: ['PLATFORM_ADMIN'] };
  if (token === TENANT_TOKEN) return { tenantKey: 'alpha', actorType: 'SERVICE', actorId: 'svc', permissions: ['ALL_FUNCTIONS'] };
  return undefined;
}

function appWith(policy: McpAuthPolicy) {
  const app = express();
  app.use('/mcp', createMcpAuth(() => policy, fakeVerify), (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}

describe('hardening G8: MCP', function () {
  describe('write tools', function () {
    type Doc = Record<string, unknown> & { _id: string };

    /** An in-memory stand-in for a generated Mongo model. */
    function fakeModel(marked = true) {
      const store = new Map<string, Doc>();
      const calls: string[] = [];
      let next = 0;
      const make = (d: Record<string, unknown>): Doc => {
        const doc = { ...d, _id: String(++next) } as Doc;
        store.set(doc._id, doc);
        return doc;
      };
      return {
        _mcpWritable: marked,
        store,
        calls,
        create: async (d: Record<string, unknown> | Record<string, unknown>[]) => {
          calls.push('create');
          return Array.isArray(d) ? d.map(make) : make(d);
        },
        findById: async (id: string) => store.get(id) ?? null,
        findByIdAndUpdate: async (id: string, data: Record<string, unknown>) => {
          calls.push('update');
          const doc = store.get(id);
          return doc ? Object.assign(doc, data) : null;
        },
        findByIdAndDelete: async (id: string) => {
          calls.push('delete');
          const doc = store.get(id) ?? null;
          store.delete(id);
          return doc;
        }
      };
    }

    const meta = (...names: string[]) => names.map((name) => ({ name, fields: [] }));

    async function connect(deps: ModelToolDeps) {
      const server = new McpServer({ name: 'g8-tools', version: '0.0.0' });
      const count = await registerModelTools(server, deps);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      const client = new Client({ name: 'g8-test', version: '0.0.0' });
      await client.connect(clientSide);
      return { client, server, count, close: async () => { await client.close(); await server.close(); } };
    }

    const text = (r: unknown) => JSON.parse((r as { content: Array<{ text: string }> }).content[0].text);

    it('gives request logs and Trash no tools, even when marked writable', async function () {
      const deps = { models: { RequestLogs: fakeModel(), Trash: fakeModel() }, metadata: meta('RequestLogs', 'Trash') };
      expect(await listModelTools(deps)).to.deep.equal([]);
      const { client, count, close } = await connect(deps);
      try {
        expect(count).to.equal(0);
        expect(client.getServerCapabilities()?.tools).to.equal(undefined);
      } finally {
        await close();
      }
    });

    it('gives hand-written (unmarked) models no tools', async function () {
      expect(await listModelTools({ models: { Notes: fakeModel(false) }, metadata: meta('Notes') })).to.deep.equal([]);
    });

    it('gives a generated model create, create_many, update and delete tools', async function () {
      const deps = { models: { Gadgets: fakeModel(), Trash: fakeModel() }, metadata: meta('Gadgets', 'Trash') };
      const { client, count, close } = await connect(deps);
      try {
        expect(count).to.equal(4);
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).to.have.members(['create_gadgets', 'create_many_gadgets', 'update_gadgets', 'delete_gadgets']);
        expect((await listModelTools(deps)).map((t) => t.name)).to.have.members(names);
      } finally {
        await close();
      }
    });

    it('creates and updates records with plain fields', async function () {
      const Gadgets = fakeModel();
      const { client, close } = await connect({ models: { Gadgets }, metadata: meta('Gadgets') });
      try {
        const created = text(await client.callTool({ name: 'create_gadgets', arguments: { name: 'a' } }));
        const updated = await client.callTool({ name: 'update_gadgets', arguments: { id: created._id, data: { name: 'b' } } });
        expect(updated.isError).to.not.equal(true);
        expect(Gadgets.store.get(created._id)?.name).to.equal('b');
      } finally {
        await close();
      }
    });

    it('refuses operator fields and _id in creates and updates, without touching the model', async function () {
      const Gadgets = fakeModel();
      Gadgets.store.set('1', { _id: '1', name: 'a' });
      const { client, close } = await connect({ models: { Gadgets }, metadata: meta('Gadgets') });
      try {
        const attempts = [
          { name: 'create_gadgets', arguments: { $where: 'sleep(1000)' } },
          { name: 'create_gadgets', arguments: { _id: 'chosen' } },
          { name: 'update_gadgets', arguments: { id: '1', data: { $set: { name: 'x' } } } },
          { name: 'update_gadgets', arguments: { id: '1', data: { 'name.$': 'x' } } },
          { name: 'update_gadgets', arguments: { id: '1', data: { _id: '2' } } },
          { name: 'create_many_gadgets', arguments: { items: [{ name: 'ok' }, { $unset: { name: 1 } }] } }
        ];
        for (const call of attempts) {
          const res = await client.callTool(call);
          expect(res.isError, JSON.stringify(call)).to.equal(true);
        }
        expect(Gadgets.calls).to.deep.equal([]);
      } finally {
        await close();
      }
    });

    it(`refuses create_many above ${MAX_CREATE_MANY} items`, async function () {
      const Gadgets = fakeModel();
      const { client, close } = await connect({ models: { Gadgets }, metadata: meta('Gadgets') });
      try {
        const items = Array.from({ length: MAX_CREATE_MANY + 1 }, (_, i) => ({ name: `n${i}` }));
        expect((await client.callTool({ name: 'create_many_gadgets', arguments: { items } })).isError).to.equal(true);
        const ok = await client.callTool({ name: 'create_many_gadgets', arguments: { items: items.slice(0, 3) } });
        expect(text(ok).created).to.equal(3);
      } finally {
        await close();
      }
    });

    it('backs a record up to Trash before deleting it', async function () {
      const Gadgets = fakeModel();
      Gadgets.store.set('7', { _id: '7', name: 'keep me' });
      const backups: TrashJobData[] = [];
      const saveToTrash = async (entry: TrashJobData) => {
        expect(Gadgets.store.has('7'), 'backup runs before the delete').to.equal(true);
        backups.push(entry);
      };
      const { client, close } = await connect({ models: { Gadgets }, metadata: meta('Gadgets'), saveToTrash });
      try {
        const res = await client.callTool({ name: 'delete_gadgets', arguments: { id: '7' } });
        expect(res.isError).to.not.equal(true);
        expect(backups).to.deep.equal([{ service: 'Gadgets', data: { _id: '7', name: 'keep me' } }]);
        expect(Gadgets.store.has('7')).to.equal(false);
      } finally {
        await close();
      }
    });

    it('deletes nothing when the Trash backup fails', async function () {
      const Gadgets = fakeModel();
      Gadgets.store.set('7', { _id: '7', name: 'keep me' });
      const saveToTrash = async () => {
        throw new Error('trash unavailable');
      };
      const { client, close } = await connect({ models: { Gadgets }, metadata: meta('Gadgets'), saveToTrash });
      try {
        const res = await client.callTool({ name: 'delete_gadgets', arguments: { id: '7' } });
        expect(res.isError).to.equal(true);
        expect(text(res).error).to.equal('trash unavailable');
        expect(Gadgets.store.has('7')).to.equal(true);
      } finally {
        await close();
      }
    });

    it('returns an error, rather than hanging, when an API-backed model rejects', async function () {
      this.timeout(5000);
      // The API model's thenable takes no rejection handler (src/services/database/api.ts).
      const failing = () => ({
        then: async (_cb: (v: unknown) => unknown) => {
          throw { status: 'error', message: 'not found' };
        }
      });
      const Remote = { ...fakeModel(), findById: failing, findByIdAndUpdate: failing };
      const { client, close } = await connect({ models: { Remote }, metadata: meta('Remote') });
      try {
        const del = await client.callTool({ name: 'delete_remote', arguments: { id: '1' } });
        expect(del.isError).to.equal(true);
        expect(text(del).error).to.equal('not found');
        const upd = await client.callTool({ name: 'update_remote', arguments: { id: '1', data: { name: 'x' } } });
        expect(upd.isError).to.equal(true);
      } finally {
        await close();
      }
    });

    it('exposes neither resources nor tools for request logs and Trash', async function () {
      const server = await createModelsMCPServer(
        { name: 'test', version: '0.0.0', transports: [] },
        { models: { RequestLogs: fakeModel(), Trash: fakeModel() }, metadata: meta('RequestLogs', 'Trash') }
      );
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      const client = new Client({ name: 'g8-test', version: '0.0.0' });
      await client.connect(clientSide);
      try {
        expect(client.getServerCapabilities()?.tools).to.equal(undefined);
        // With nothing to expose the server has no resource handlers: an empty list or "Method not found".
        const orNone = <T>(p: Promise<T>, pick: (r: T) => string[]) => p.then(pick, () => [] as string[]);
        const uris = await orNone(client.listResources(), (r) => r.resources.map((x) => x.uri));
        const templates = await orNone(client.listResourceTemplates(), (r) => r.resourceTemplates.map((x) => x.uriTemplate));
        for (const uri of [...uris, ...templates]) {
          expect(uri).to.not.match(/^(requestlogs|trash):\/\//);
        }
        const read = await client.readResource({ uri: 'requestlogs://list' }).then(
          () => 'served',
          () => 'refused'
        );
        expect(read).to.equal('refused');
      } finally {
        await client.close();
        await server.close();
      }
    });

    it('refuses request logs and Trash in the resource helpers too', async function () {
      for (const name of ['RequestLogs', 'Trash']) {
        await expect(getModelListResource(name)).to.be.rejectedWith(/not found/);
        await expect(getModelRecordResource(name, '0'.repeat(24))).to.be.rejectedWith(/not found/);
        await expect(getModelSearchResource(name, 'x')).to.be.rejectedWith(/not found/);
      }
    });

    it('hides request logs and Trash from /mcp/config and /mcp/info', async function () {
      const { createTestServer } = await import('../helpers.js');
      const test = await createTestServer();
      try {
        const config = await request(test.app).get('/mcp/config').expect(200);
        const info = await request(test.app).get('/mcp/info').expect(200);
        const text = JSON.stringify([config.body, info.body]).toLowerCase();
        expect(text).to.not.include('requestlogs://');
        expect(text).to.not.include('trash://');
      } finally {
        test.server.closeAllConnections();
        await new Promise<void>((resolve) => test.server.close(() => resolve()));
      }
    });
  });

  describe('authentication', function () {
    it('hides every route when MCP is off', async function () {
      const res = await request(appWith({ enabled: false, anonymousAllowed: true })).get('/mcp/info');
      expect(res.status).to.equal(404);
    });

    it("requires a platform administrator's access token", async function () {
      const app = appWith({ enabled: true, anonymousAllowed: false });
      const none = await request(app).get('/mcp/info');
      expect(none.status).to.equal(401);
      expect(none.headers['www-authenticate']).to.match(/^Bearer realm="mcp"/);
      expect((await request(app).get('/mcp/info').set('Authorization', 'Bearer forged.token.sig')).status).to.equal(401);
      expect((await request(app).get('/mcp/info').set('Authorization', TOKEN)).status).to.equal(401);
      expect((await request(app).get('/mcp/info').set('Authorization', `Basic ${Buffer.from('ops:x').toString('base64')}`)).status).to.equal(401);
      expect((await request(app).get('/mcp/info').set('Authorization', `Bearer ${TENANT_TOKEN}`)).status).to.equal(403);
      expect((await request(app).get('/mcp/info').set('Authorization', `Bearer ${TOKEN}`)).status).to.equal(200);
    });

    it('lets local development in without credentials, but still checks credentials that are sent', async function () {
      const app = appWith({ enabled: true, anonymousAllowed: true });
      expect((await request(app).get('/mcp/info')).status).to.equal(200);
      expect((await request(app).get('/mcp/info').set('Authorization', 'Bearer forged.token.sig')).status).to.equal(401);
      expect((await request(app).get('/mcp/info').set('Authorization', `Bearer ${TENANT_TOKEN}`)).status).to.equal(403);
    });

    it('allows calls without credentials only in development and test', function () {
      expect(anonymousMcpAllowed('development')).to.equal(true);
      expect(anonymousMcpAllowed('test')).to.equal(true);
      expect(anonymousMcpAllowed('production')).to.equal(false);
      expect(anonymousMcpAllowed('staging')).to.equal(false);
    });
  });

  describe('enablement', function () {
    it('runs MCP when asked for, and by default only in development', function () {
      expect(resolveMcpEnabled({ requested: true, nodeEnv: 'production' })).to.equal(true);
      expect(resolveMcpEnabled({ requested: false, nodeEnv: 'production' })).to.equal(false);
      expect(resolveMcpEnabled({ requested: false, nodeEnv: 'development' })).to.equal(true);
      expect(resolveMcpEnabled({ requested: true, nodeEnv: 'test' })).to.equal(true);
      expect(resolveMcpEnabled({ requested: false, nodeEnv: 'test' })).to.equal(false);
    });
  });
});
