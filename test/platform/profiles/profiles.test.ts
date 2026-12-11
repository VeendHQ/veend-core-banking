/**
 * S12: deployment profiles (ADR-011 decision 6, modular strategy §3.7).
 * Acceptance (roadmap P0 "Deployment profiles"): each profile boots with only its capabilities' routes
 * registered (route-table test), and only its process types start.
 */

import { expect } from 'chai';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import {
  PROCESS_TYPES,
  PROFILES,
  PROFILE_NAMES,
  ProfileError,
  activeProfile,
  assertProcessAllowed,
  capabilityEnabled,
  profileNamed,
  type DeploymentProfile
} from '../../../src/config/profiles.js';
import { createChannelApp } from '../../../src/api/channel/server.js';
import { FINERACT_RESOURCES, resourcesFor, type FineractResource } from '../../../src/api/fineract/resources.js';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { CAPABILITIES, BUSINESS_CAPABILITIES } from '../../../src/platform/tenancy/capabilities.js';
import { ensureTestDatabase } from '../helpers/db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MAIN = path.join(root, 'src/main.ts');
const API = '/fineract-provider/api/v1';

/** One probe resource per business capability, as P1+ slices will add them (e.g. `/loans` for lending). */
const PROBES: FineractResource[] = BUSINESS_CAPABILITIES.map((capability) => ({
  path: `/probe-${capability}`,
  capability,
  scope: 'platform',
  router: express.Router().get('/', (_req, res) => {
    res.json({ capability });
  })
}));

function appFor(profile: DeploymentProfile) {
  return express().use('/fineract-provider', createFineractRouter({ profile, resources: [...FINERACT_RESOURCES, ...PROBES] }));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  return { ...process.env, LOG_FORMAT: 'json', MONGO_ENABLED: 'false', ...extra };
}

describe('config/profiles (S12)', function () {
  it('defines lender, treasury and bank, each with the kernel', function () {
    expect(PROFILE_NAMES).to.deep.equal(['lender', 'treasury', 'bank']);
    for (const name of PROFILE_NAMES) expect(PROFILES[name].capabilities, name).to.include('kernel');
    expect(PROFILES.lender.capabilities).to.have.members(['kernel', 'lending', 'risk', 'insight']);
    expect(PROFILES.treasury.capabilities).to.have.members(['kernel', 'deposits', 'insight']);
    expect(PROFILES.bank.capabilities).to.have.members([...CAPABILITIES]);
  });

  it('runs channel-api and report-worker in the bank profile only', function () {
    expect(PROFILES.bank.processes).to.have.members([...PROCESS_TYPES]);
    for (const name of ['lender', 'treasury'] as const) {
      expect(PROFILES[name].processes).to.have.members(['api', 'worker', 'clock']);
      expect(() => assertProcessAllowed('channel-api', PROFILES[name])).to.throw(ProfileError, /does not run channel-api/);
      expect(() => assertProcessAllowed('report-worker', PROFILES[name])).to.throw(ProfileError);
    }
    expect(assertProcessAllowed('channel-api', PROFILES.bank)).to.equal('channel-api');
    expect(() => assertProcessAllowed('scheduler', PROFILES.bank)).to.throw(ProfileError, /Unknown process type/);
  });

  it('resolves profiles by name and defaults to lender', function () {
    expect(profileNamed('bank')).to.equal(PROFILES.bank);
    expect(() => profileNamed('mfb')).to.throw(ProfileError);
    expect(activeProfile().name).to.equal('lender');
    expect(capabilityEnabled('lending')).to.equal(true);
    expect(capabilityEnabled('payments')).to.equal(false);
  });

  describe('route table per profile (acceptance)', function () {
    for (const name of PROFILE_NAMES) {
      const profile = PROFILES[name];

      it(`${name}: mounts the platform resources and only its capabilities' resources`, async function () {
        const app = appFor(profile);
        const mounted = resourcesFor(profile, [...FINERACT_RESOURCES, ...PROBES]);
        const served = mounted.map((r) => r.path);
        // By entry, not path: two capabilities may serve one path (/runreports: the kernel's and lending's reports).
        for (const resource of FINERACT_RESOURCES) {
          const enabled = resource.capability === undefined || profile.capabilities.includes(resource.capability);
          const label = `${resource.path} (${resource.capability ?? 'platform'})`;
          if (enabled) expect(mounted, label).to.include(resource);
          else expect(mounted, label).to.not.include(resource);
        }

        for (const probe of PROBES) {
          const res = await request(app).get(`${API}${probe.path}`);
          if (profile.capabilities.includes(probe.capability!)) {
            expect(res.status, `${name} ${probe.path}`).to.equal(200);
            expect(served).to.include(probe.path);
          } else {
            expect(res.status, `${name} ${probe.path}`).to.equal(404);
            expect(res.body.userMessageGlobalisationCode, probe.path).to.match(/not\.found|resource/i);
            expect(served).to.not.include(probe.path);
          }
        }
        // Platform resources answer under every profile (401 here: they are there, the caller is not signed in).
        expect((await request(app).get(`${API}/businessdate`)).status).to.equal(401);
      });
    }
  });
});

describe('channel-api app (S12 skeleton)', function () {
  it('answers liveness, readiness and 404 for everything else', async function () {
    const up = createChannelApp({ readiness: async () => true });
    expect((await request(up).get('/health/live')).body).to.deep.equal({ alive: true, process: 'channel-api' });
    expect((await request(up).get('/health/ready')).status).to.equal(200);
    expect((await request(up).post('/internal/nip').send({})).status).to.equal(404);
    expect((await request(up).get('/fineract-provider/api/v1/loans')).status).to.equal(404);

    const down = createChannelApp({ readiness: async () => false });
    const res = await request(down).get('/health/ready');
    expect(res.status).to.equal(503);
    expect(res.body).to.deep.equal({ ready: false, process: 'channel-api' });
  });

  it('refuses oversized messages', async function () {
    const app = createChannelApp({ readiness: async () => true });
    const res = await request(app).post('/anything').set('content-type', 'application/json').send(JSON.stringify({ x: 'a'.repeat(300_000) }));
    expect(res.status).to.equal(413);
  });
});

describe('src/main.ts process start (S12)', function () {
  this.timeout(60_000);

  before(async function () {
    await ensureTestDatabase();
  });

  function run(args: string[], env: Record<string, string>) {
    return spawnSync(process.execPath, ['--import', 'tsx', MAIN, ...args], { cwd: root, env: childEnv(env), encoding: 'utf8', timeout: 30_000 });
  }

  it('refuses a process type the profile does not run, before connecting to anything', function () {
    for (const [profile, type] of [
      ['lender', 'channel-api'],
      ['treasury', 'report-worker']
    ]) {
      const result = run([type], { DEPLOYMENT_PROFILE: profile });
      expect(result.status, `${profile} ${type}: ${result.stderr}`).to.equal(1);
      const line = JSON.parse(result.stdout.trim().split('\n').pop()!);
      expect(line).to.include({ level: 'error', process: type, profile });
      expect(line.message).to.match(new RegExp(`does not run ${type}`));
    }
  });

  it('refuses an unknown process type', function () {
    const result = run(['scheduler'], { DEPLOYMENT_PROFILE: 'bank' });
    expect(result.status).to.equal(1);
    expect(result.stdout).to.match(/Unknown process type \\"scheduler\\"/);
  });

  it('boots channel-api under the bank profile, serves readiness, and stops on SIGTERM', async function () {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, 'channel-api'], {
      cwd: root,
      env: childEnv({ DEPLOYMENT_PROFILE: 'bank', CHANNEL_API_PORT: String(port) })
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    try {
      const deadline = Date.now() + 30_000;
      while (!out.includes('channel-api listening')) {
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`channel-api did not start:\n${out}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      const res = await fetch(`http://127.0.0.1:${port}/health/ready`);
      expect(res.status).to.equal(200);
      const lines = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.find((l) => l.message === 'Starting channel-api')).to.include({ process: 'channel-api', profile: 'bank', service: 'fineract-mod' });
    } finally {
      const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
      child.kill('SIGTERM');
      expect(await exited).to.equal(0);
    }
  });

  it('boots report-worker under the bank profile (read-only sessions), and stops on SIGTERM', async function () {
    const child = spawn(process.execPath, ['--import', 'tsx', MAIN, 'report-worker'], {
      cwd: root,
      env: childEnv({ DEPLOYMENT_PROFILE: 'bank' })
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    try {
      const deadline = Date.now() + 30_000;
      while (!out.includes('report-worker ready')) {
        if (Date.now() > deadline || child.exitCode !== null) throw new Error(`report-worker did not start:\n${out}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(out).to.match(/DATABASE_REPLICA_URL is not set/);
    } finally {
      const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
      child.kill('SIGTERM');
      expect(await exited).to.equal(0);
    }
  });
});
