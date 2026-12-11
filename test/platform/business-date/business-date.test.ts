/**
 * S10: business date (FR-PLT-08, BR-PLT-05; processing §5). Acceptance (roadmap P0): the date never
 * goes backwards.
 */

import { expect } from 'chai';
import express from 'express';
import fc from 'fast-check';
import request from 'supertest';
import { createFineractRouter } from '../../../src/api/fineract/router.js';
import { BUSINESS_DATE_ROUTES } from '../../../src/api/fineract/businessdate.js';
import { TENANT_ROUTES } from '../../../src/api/fineract/tenants.js';
import {
  BusinessDateClock,
  CLOCK_ACTOR_ID,
  addDays,
  daysBetween,
  isIsoDate,
  platformOverridePrincipal,
  readBusinessDates,
  todayIn,
  updateBusinessDate
} from '../../../src/platform/business-date/index.js';
import { CommandBus, CommandRegistry, DomainRuleError, TransactionLimitExceededError } from '../../../src/platform/commands/index.js';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import { OutboxDispatcher, type OutboxRecord } from '../../../src/platform/outbox/index.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { createWidgetTable, principal, widgetRegistry } from '../commands/fixtures.js';

const API = '/fineract-provider/api/v1';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

describe('platform/business-date dates (unit)', function () {
  it('knows real calendar dates', function () {
    expect(isIsoDate('2028-02-29')).to.equal(true);
    expect(isIsoDate('2026-02-29')).to.equal(false);
    expect(isIsoDate('2026-13-01')).to.equal(false);
    expect(isIsoDate('2026-1-01')).to.equal(false);
  });

  it('adds days across months, years and leap days', function () {
    expect(addDays('2026-12-31', 1)).to.equal('2027-01-01');
    expect(addDays('2028-03-01', -1)).to.equal('2028-02-29');
    expect(daysBetween('2026-12-09', '2027-01-08')).to.equal(30);
  });

  it("takes today from the tenant's timezone", function () {
    const instant = new Date('2026-12-09T23:30:00Z');
    expect(todayIn('UTC', instant)).to.equal('2026-12-09');
    expect(todayIn('Africa/Lagos', instant)).to.equal('2026-12-10');
    expect(todayIn('America/New_York', instant)).to.equal('2026-12-09');
  });
});

describe('platform/business-date (S10)', function () {
  const registry = widgetRegistry({ runs: 0 }).register(updateBusinessDate);
  const bus = new CommandBus(registry);
  const admin = principal({ actorId: 'ops', permissions: ['ALL_FUNCTIONS'] });
  const platformAdmin = principal({ tenantKey: null, actorType: 'PLATFORM', actorId: 'ops-admin', permissions: ['PLATFORM_ADMIN'] });
  // Most tests move dates well past the calendar, which takes the platform administrator's override.
  const move = (type: 'BUSINESS_DATE' | 'COB_DATE', date: string, tenantKey = 'alpha') =>
    bus.execute('UPDATE_BUSINESS_DATE', { type, date }, { principal: platformOverridePrincipal(platformAdmin, tenantKey) });
  const dates = (tenant = 'alpha') => withTenantTx(tenant, (tx) => readBusinessDates(tx));

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(getPool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha', timezone: 'Africa/Lagos' });
    await provisionTenant({ key: 'east', name: 'Far east', timezone: 'Pacific/Kiritimati' });
    await provisionTenant({ key: 'west', name: 'Far west', timezone: 'Pacific/Pago_Pago' });
    await createWidgetTable(getPool());
  });

  after(async function () {
    await dropAppSchemas(getPool());
    await closeSequelize();
    await closePools();
  });

  it("starts each tenant on today in its own timezone, with COB the day before", async function () {
    for (const [tenant, tz] of [['alpha', 'Africa/Lagos'], ['east', 'Pacific/Kiritimati'], ['west', 'Pacific/Pago_Pago']]) {
      const d = await dates(tenant);
      expect(d.business, tenant).to.equal(todayIn(tz));
      expect(d.cob, tenant).to.equal(addDays(d.business, -1));
    }
    // UTC+14 and UTC−11 are always on different dates.
    expect((await dates('east')).business).to.not.equal((await dates('west')).business);
  });

  describe('UPDATE_BUSINESS_DATE', function () {
    it('moves the business date forward, COB with it, and records and announces the change', async function () {
      const before = await dates();
      const target = addDays(before.business, 1);
      const out = await move('BUSINESS_DATE', target);
      const parts = (date: string) => date.split('-').map(Number);
      expect(out.body).to.deep.equal({ changes: { businessDate: parts(target), cobDate: parts(before.business) } });
      expect(await dates()).to.deep.equal({ business: target, cob: before.business });

      const { rows: log } = await getPool().query('SELECT business_date, entity FROM t_alpha.command_log WHERE id = $1', [out.commandId]);
      expect(log[0]).to.deep.equal({ business_date: target, entity: 'business_date' });
      const { rows: audit } = await getPool().query('SELECT before, after FROM t_alpha.entity_audit WHERE command_id = $1', [out.commandId]);
      expect(audit[0]).to.deep.equal({ before, after: { business: target, cob: before.business } });
      const { rows: events } = await getPool().query('SELECT type, payload, business_date FROM t_alpha.outbox_event WHERE command_id = $1', [out.commandId]);
      expect(events[0]).to.deep.include({ type: 'business_date.changed', business_date: target });
      expect(events[0].payload).to.deep.equal({
        businessDate: { from: before.business, to: target },
        cobDate: { from: before.cob, to: before.business },
        skippedCobDates: [],
        skippedCobDateCount: 0
      });
    });

    it('changes nothing for the current date', async function () {
      const before = await dates();
      const out = await move('BUSINESS_DATE', before.business);
      expect(out.body).to.deep.equal({});
      expect(await dates()).to.deep.equal(before);
      const { rows } = await getPool().query('SELECT 1 FROM t_alpha.outbox_event WHERE command_id = $1', [out.commandId]);
      expect(rows).to.have.length(0);
    });

    it('lists the COB dates skipped by a jump, in order (BR-PLT-05)', async function () {
      const before = await dates();
      const out = await move('BUSINESS_DATE', addDays(before.business, 4));
      const { rows } = await getPool().query('SELECT payload FROM t_alpha.outbox_event WHERE command_id = $1', [out.commandId]);
      expect(rows[0].payload.skippedCobDates).to.deep.equal([1, 2, 3].map((n) => addDays(before.cob, n)));
      expect(rows[0].payload.skippedCobDateCount).to.equal(3);
    });

    it('refuses to move either date backwards', async function () {
      const before = await dates();
      const back = await rejection(move('BUSINESS_DATE', addDays(before.business, -1)));
      expect(back).to.be.instanceOf(DomainRuleError);
      expect((back as DomainRuleError).code).to.equal('error.msg.businessdate.cannot.go.backwards');
      const cobBack = await rejection(move('COB_DATE', addDays(before.cob, -1)));
      expect((cobBack as DomainRuleError).code).to.equal('error.msg.cobdate.cannot.go.backwards');
      expect(await dates()).to.deep.equal(before);
    });

    it('takes a COB date on its own, but keeps it before the business date', async function () {
      // Until COB (P2) moves the COB date on its own, it is always business − 1, so the only valid
      // COB_DATE request repeats it.
      const before = await dates();
      const out = await move('COB_DATE', before.cob);
      expect(out.body).to.deep.equal({});
      const err = await rejection(move('COB_DATE', before.business));
      expect((err as DomainRuleError).code).to.equal('error.msg.cobdate.not.before.businessdate');
    });

    it('refuses malformed dates and unknown types', async function () {
      for (const input of [{ type: 'BUSINESS_DATE', date: '2026-02-30' }, { type: 'TODAY', date: '2030-01-01' }, { type: 'BUSINESS_DATE', date: '2030-01-01', extra: 1 }]) {
        const err = await rejection(bus.execute('UPDATE_BUSINESS_DATE', input, { principal: admin }));
        expect(err.name, JSON.stringify(input)).to.equal('CommandValidationError');
      }
    });
  });

  describe('the database holds the rules too', function () {
    it('refuses a backwards date, COB on or after the business date, and new or deleted rows', async function () {
      const before = await dates();
      const attempts = [
        ["UPDATE business_date SET date = date - 1 WHERE type = 'BUSINESS'", /cannot move backwards/],
        ["UPDATE business_date SET date = date - 1 WHERE type = 'COB'", /cannot move backwards/],
        ["UPDATE business_date SET date = date + 30 WHERE type = 'COB'", /must be before the business date/],
        ["INSERT INTO business_date (type, date) VALUES ('BUSINESS', '2030-01-01')", /permission denied/],
        ['DELETE FROM business_date', /permission denied/],
        ["UPDATE business_date SET type = 'COB' WHERE type = 'BUSINESS'", /permission denied/]
      ] as const;
      for (const [sql, message] of attempts) {
        const err = await rejection(withTenantTx('alpha', (tx) => tx.execute(sql)));
        expect(err.message, sql).to.match(message);
      }
      // Even the schema owner cannot move a date backwards.
      expect(await rejection(getPool().query("UPDATE t_alpha.business_date SET date = date - 1 WHERE type = 'BUSINESS'"))).to.have.property(
        'message'
      ).that.matches(/cannot move backwards/);
      expect(await dates()).to.deep.equal(before);
    });
  });

  describe('never backwards (acceptance)', function () {
    it('holds for any sequence of requested dates (property)', async function () {
      this.timeout(120_000);
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.record({ type: fc.constantFrom('BUSINESS_DATE' as const, 'COB_DATE' as const), offset: fc.integer({ min: -4, max: 4 }) }), {
            minLength: 1,
            maxLength: 6
          }),
          async (steps) => {
            for (const step of steps) {
              const before = await dates();
              const base = step.type === 'BUSINESS_DATE' ? before.business : before.cob;
              await move(step.type, addDays(base, step.offset)).catch((err: unknown) => {
                if (!(err instanceof DomainRuleError)) throw err;
              });
              const after = await dates();
              expect(after.business >= before.business, 'business date').to.equal(true);
              expect(after.cob >= before.cob, 'COB date').to.equal(true);
              expect(after.cob < after.business, 'COB before business').to.equal(true);
            }
          }
        ),
        { numRuns: 25 }
      );
    });

    it('holds under concurrent requests: the latest date wins and nothing moves back', async function () {
      this.timeout(60_000);
      const start = (await dates()).business;
      const targets = Array.from({ length: 12 }, (_, i) => addDays(start, (i * 7) % 12));
      const results = await Promise.allSettled(targets.map((t) => move('BUSINESS_DATE', t)));
      for (const r of results) if (r.status === 'rejected') expect(r.reason).to.be.instanceOf(DomainRuleError);
      expect((await dates()).business).to.equal(targets.reduce((a, b) => (a > b ? a : b)));
    });
  });

  describe('what records the business date', function () {
    it('daily transaction limits count per business day (FR-PLT-11)', async function () {
      const { rows } = await getPool().query<{ id: string }>("INSERT INTO t_alpha.role (name) VALUES ('DAILY') RETURNING id");
      await getPool().query("INSERT INTO t_alpha.transaction_limit (role_id, permission_code, currency, per_day_max) VALUES ($1, 'REPAYMENT_LOAN', 'NGN', 1000)", [rows[0].id]);
      const teller = principal({ actorId: 'teller', roles: [{ id: Number(rows[0].id), name: 'DAILY', description: null }] });
      const pay = (amount: number, key: string) => bus.execute('PAY_WIDGET', { widget: 'bd', amount }, { principal: teller, idempotencyKey: key });
      await pay(1000, 'bd-1');
      expect(await rejection(pay(1, 'bd-2'))).to.be.instanceOf(TransactionLimitExceededError);
      await move('BUSINESS_DATE', addDays((await dates()).business, 1));
      await pay(1, 'bd-3');
    });

    it('event envelopes carry the business date they were written on', async function () {
      const records: OutboxRecord[] = [];
      await new OutboxDispatcher({ sink: { name: 'memory', publish: async (r) => void records.push(...r) }, tenants: async () => ['alpha'] }).runOnce();
      await bus.execute('CREATE_WIDGET', { name: 'bd-event' }, { principal: admin });
      await new OutboxDispatcher({ sink: { name: 'memory', publish: async (r) => void records.push(...r) }, tenants: async () => ['alpha'] }).runOnce();
      expect(records.at(-1)!.envelope.businessDate).to.equal((await dates()).business);
    });
  });

  describe('the clock', function () {
    const lagos = { key: 'alpha', timezone: 'Africa/Lagos' };
    const at = (date: string) => () => new Date(`${date}T12:00:00Z`);

    it('rolls a tenant to today in its timezone through the bus, once', async function () {
      const current = (await dates()).business;
      const today = addDays(current, 2);
      const clock = new BusinessDateClock({ bus: new CommandBus(registry, { now: at(today) }), now: at(today), tenants: async () => [lagos] });
      expect(await clock.rollAll()).to.deep.equal([{ tenant: 'alpha', from: current, to: today }]);
      expect(await dates()).to.deep.equal({ business: today, cob: addDays(today, -1) });
      expect(await clock.rollAll()).to.deep.equal([]);

      const { rows } = await getPool().query(
        "SELECT actor_type, actor_id, idempotency_key, status FROM t_alpha.command_log WHERE type = 'UPDATE_BUSINESS_DATE' ORDER BY chain_seq DESC LIMIT 1"
      );
      expect(rows[0]).to.deep.equal({ actor_type: 'PLATFORM', actor_id: CLOCK_ACTOR_ID, idempotency_key: `clock-${today}`, status: 'SUCCEEDED' });
    });

    it('leaves a date that operations moved ahead of the calendar', async function () {
      const current = (await dates()).business;
      const clock = new BusinessDateClock({ bus, now: at(addDays(current, -3)), tenants: async () => [lagos] });
      expect(await clock.rollAll()).to.deep.equal([]);
      expect((await dates()).business).to.equal(current);
    });

    it('elects one leader; another takes over when it lets go', async function () {
      const a = new BusinessDateClock({ bus });
      const b = new BusinessDateClock({ bus });
      try {
        expect(await a.acquireLeadership()).to.equal(true);
        expect(await b.acquireLeadership()).to.equal(false);
        expect(a.isLeader && !b.isLeader).to.equal(true);
        await a.releaseLeadership();
        expect(await b.acquireLeadership()).to.equal(true);
      } finally {
        await a.releaseLeadership();
        await b.releaseLeadership();
      }
    });

    it('rolls on its own once started, only as leader', async function () {
      const current = (await dates()).business;
      const target = addDays(current, 1);
      const blocker = new BusinessDateClock({ bus });
      expect(await blocker.acquireLeadership()).to.equal(true);
      const clock = new BusinessDateClock({ bus: new CommandBus(registry, { now: at(target) }), now: at(target), intervalMs: 50, tenants: async () => [lagos] });
      clock.start();
      try {
        await new Promise((r) => setTimeout(r, 300));
        expect((await dates()).business, 'not the leader, so no roll').to.equal(current);
        await blocker.releaseLeadership();
        for (let i = 0; i < 40 && (await dates()).business !== target; i++) await new Promise((r) => setTimeout(r, 50));
        expect((await dates()).business).to.equal(target);
        expect(clock.isLeader).to.equal(true);
      } finally {
        await clock.stop();
        await blocker.releaseLeadership();
      }
    });

    it('hands the tenants to its follow-up after each tick as leader (close of business hangs off this)', async function () {
      const seen: string[][] = [];
      const clock = new BusinessDateClock({
        bus,
        intervalMs: 50,
        tenants: async () => [lagos],
        afterTick: (tenants) => {
          seen.push([...tenants]);
          if (seen.length === 1) throw new Error('a failing follow-up does not stop the clock');
        }
      });
      clock.start();
      try {
        for (let i = 0; i < 40 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
        expect(seen.slice(0, 2)).to.deep.equal([[lagos.key], [lagos.key]]);
      } finally {
        await clock.stop();
      }
    });
  });

  describe('the one-day limit on manual moves (decided 2026-12-09)', function () {
    const tenantOps = principal({ tenantKey: 'east', actorId: 'east-ops', permissions: ['UPDATE_BUSINESS_DATE'] });
    const byTenant = (date: string) => bus.execute('UPDATE_BUSINESS_DATE', { type: 'BUSINESS_DATE', date }, { principal: tenantOps });

    it('lets tenant operations move the business date to tomorrow at most', async function () {
      const today = todayIn('Pacific/Kiritimati');
      expect((await dates('east')).business).to.equal(today);
      await byTenant(addDays(today, 1));
      const err = await rejection(byTenant(addDays(today, 2)));
      expect((err as DomainRuleError).code).to.equal('error.msg.businessdate.too.far.ahead');
      expect((err as DomainRuleError).args).to.deep.equal([addDays(today, 2), addDays(today, 1)]);
      expect(await rejection(byTenant('2062-12-09'))).to.be.instanceOf(DomainRuleError);
      expect((await dates('east')).business).to.equal(addDays(today, 1));
      expect((await byTenant(addDays(today, 1))).body, 'repeating the current date is fine').to.deep.equal({});
    });

    it('lets a platform administrator go further, and only an administrator', async function () {
      const target = addDays(todayIn('Pacific/Kiritimati'), 10);
      await move('BUSINESS_DATE', target, 'east');
      expect((await dates('east')).business).to.equal(target);
      expect(() => platformOverridePrincipal(principal(), 'east')).to.throw(TypeError);
      const { rows } = await getPool().query(
        "SELECT actor_type, actor_id FROM t_east.command_log WHERE type = 'UPDATE_BUSINESS_DATE' ORDER BY chain_seq DESC LIMIT 1"
      );
      expect(rows[0]).to.deep.equal({ actor_type: 'PLATFORM', actor_id: 'ops-admin' });
    });

    it('serves the override at POST /tenants/{key}/businessdate, to platform administrators only', async function () {
      let caller = platformAdmin;
      const app = express()
        .use(express.json())
        .use(
          '/fineract-provider',
          createFineractRouter({
            authenticator: (req, _res, next) => {
              req.principal = caller;
              next();
            },
            resources: [{ path: '/tenants', routes: TENANT_ROUTES, scope: 'platform' }]
          })
        );
      const target = addDays((await dates('east')).business, 30);
      const [y, m, d] = target.split('-').map(Number);
      const body = { type: 'BUSINESS_DATE', date: `${d}/${m}/${y}`, dateFormat: 'd/M/yyyy', locale: 'en' };
      const ok = await request(app).post(`${API}/tenants/east/businessdate`).send(body);
      expect(ok.status, JSON.stringify(ok.body)).to.equal(200);
      expect(ok.body.changes.businessDate).to.deep.equal([y, m, d]);
      expect((await dates('east')).business).to.equal(target);

      const back = await request(app).post(`${API}/tenants/east/businessdate`).send({ ...body, date: '1/1/2020' });
      expect(back.status).to.equal(403);
      expect(back.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.businessdate.cannot.go.backwards');
      expect((await request(app).post(`${API}/tenants/nosuch/businessdate`).send(body)).status).to.equal(404);

      caller = principal({ tenantKey: 'east', permissions: ['ALL_FUNCTIONS'] });
      expect((await request(app).post(`${API}/tenants/east/businessdate`).send(body)).status).to.equal(403);
    });
  });

  describe('GET and POST /businessdate', function () {
    let perms = 'ALL_FUNCTIONS';
    const app = express()
      .use(express.json())
      .use(
        '/fineract-provider',
        createFineractRouter({
          authenticator: (req, _res, next) => {
            req.principal = principal({ tenantKey: 'west', actorId: 'ops-http', permissions: perms.split(',') });
            next();
          },
          resources: [{ path: '/businessdate', routes: BUSINESS_DATE_ROUTES }]
        })
      );
    const parts = (d: string) => d.split('-').map(Number);

    it('lists both dates as Fineract does', async function () {
      const d = await dates('west');
      const res = await request(app).get(`${API}/businessdate`);
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal([
        { description: 'Business Date', type: 'BUSINESS_DATE', date: parts(d.business) },
        { description: 'Close of Business Date', type: 'COB_DATE', date: parts(d.cob) }
      ]);
      expect((await request(app).get(`${API}/businessdate/COB_DATE`)).body).to.deep.equal({ description: 'Close of Business Date', type: 'COB_DATE', date: parts(d.cob) });
      const missing = await request(app).get(`${API}/businessdate/TODAY`);
      expect(missing.status).to.equal(404);
      expect(missing.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.businessdate.type.not.found');
    });

    it('moves the date from a Fineract body with dateFormat and locale', async function () {
      const target = addDays((await dates('west')).business, 1);
      const [y, m, d] = parts(target);
      const month = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en', { month: 'long', timeZone: 'UTC' });
      const res = await request(app)
        .post(`${API}/businessdate`)
        .send({ type: 'BUSINESS_DATE', date: `${d} ${month} ${y}`, dateFormat: 'dd MMMM yyyy', locale: 'en' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body.changes.businessDate).to.deep.equal([y, m, d]);
      expect((await dates('west')).business).to.equal(target);
    });

    it('answers 400, 403 and the domain rule in Fineract shape', async function () {
      const noLocale = await request(app).post(`${API}/businessdate`).send({ type: 'BUSINESS_DATE', date: '01 January 2020', dateFormat: 'dd MMMM yyyy' });
      expect(noLocale.status).to.equal(400);
      expect(noLocale.body.errors[0].userMessageGlobalisationCode).to.equal('validation.msg.missing.locale.parameter');

      const badType = await request(app).post(`${API}/businessdate`).send({ type: 'TODAY', date: '01 January 2030', dateFormat: 'dd MMMM yyyy', locale: 'en' });
      expect(badType.status).to.equal(400);
      expect(badType.body.errors[0].parameterName).to.equal('type');

      const back = await request(app).post(`${API}/businessdate`).send({ type: 'BUSINESS_DATE', date: '01 January 2020', dateFormat: 'dd MMMM yyyy', locale: 'en' });
      expect(back.status).to.equal(403);
      expect(back.body.userMessageGlobalisationCode).to.equal('validation.msg.domain.rule.violation');
      expect(back.body.errors[0].userMessageGlobalisationCode).to.equal('error.msg.businessdate.cannot.go.backwards');

      perms = 'READ_BUSINESS_DATE';
      try {
        expect((await request(app).get(`${API}/businessdate`)).status).to.equal(200);
        const denied = await request(app).post(`${API}/businessdate`).send({ type: 'BUSINESS_DATE', date: '01 January 2030', dateFormat: 'dd MMMM yyyy', locale: 'en' });
        expect(denied.status).to.equal(403);
        expect(denied.body.errors[0].defaultUserMessage).to.equal('User has no authority to: UPDATE_BUSINESS_DATE');
      } finally {
        perms = 'ALL_FUNCTIONS';
      }
    });
  });

  it('registers UPDATE_BUSINESS_DATE with the application registry', async function () {
    const { commandRegistry } = await import('../../../src/platform/commands/index.js');
    expect(commandRegistry.has('UPDATE_BUSINESS_DATE')).to.equal(true);
    expect(new CommandRegistry().has('UPDATE_BUSINESS_DATE')).to.equal(false);
  });
});
