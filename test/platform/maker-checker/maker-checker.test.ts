/**
 * P1 maker-checker (FR-PLT-06, BR-PLT-03, BR-PLT-04; roadmap P1 "Maker ≠ checker enforced; expired → EXPIRED").
 * The HTTP half is ./api.test.ts.
 */

import { expect } from 'chai';
import { closePools, getPool } from '../../../src/platform/db/pg.js';
import { migratePlatform } from '../../../src/platform/db/migrator.js';
import { closeSequelize } from '../../../src/platform/db/sequelize.js';
import {
  CommandBus,
  CommandNotPermittedError,
  DomainRuleError,
  MakerCheckerEntryNotFoundError,
  TransactionLimitExceededError,
  verifyCommandChain
} from '../../../src/platform/commands/index.js';
import { instantIn } from '../../../src/platform/business-date/dates.js';
import { invalidateGrants } from '../../../src/platform/iam/permissions.js';
import { Money } from '../../../src/platform/money/index.js';
import {
  canCheck,
  deleteRequest,
  ENTRY_EXPIRED,
  expireRequests,
  listCheckable,
  needsApproval,
  NOT_AWAITING_APPROVAL,
  rejectRequest,
  SAME_MAKER_CHECKER,
  ttlHours
} from '../../../src/platform/maker-checker/index.js';
import { provisionTenant } from '../../../src/platform/tenancy/provisioner.js';
import { tenantDirectory } from '../../../src/platform/tenancy/registry.js';
import { withTenantTx } from '../../../src/platform/tx/index.js';
import { dropAppSchemas, ensureTestDatabase } from '../helpers/db.js';
import { createWidgetTable, principal, widgetRegistry, type Probe } from '../commands/fixtures.js';

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected the promise to reject');
}

const HOUR = 3_600_000;

describe('platform/maker-checker policy (unit)', function () {
  const ngn = (v: string) => Money.of(v, 'NGN');

  it('holds when enabled, and with a threshold only above it in its currency', function () {
    expect(needsApproval({ enabled: false }, ngn('1000000000'))).to.equal(false);
    expect(needsApproval({ enabled: true })).to.equal(true);
    const policy = { enabled: true, threshold: ngn('1000') };
    expect(needsApproval(policy, ngn('1000'))).to.equal(false);
    expect(needsApproval(policy, ngn('-1000'))).to.equal(false);
    expect(needsApproval(policy, ngn('1000.01'))).to.equal(true);
    expect(needsApproval(policy, Money.of('1', 'USD'))).to.equal(true);
    expect(needsApproval(policy)).to.equal(true);
  });

  it('lets <PERMISSION>_CHECKER, CHECKER_SUPER_USER and ALL_FUNCTIONS check, never platform principals', function () {
    expect(canCheck(principal({ permissions: ['CREATE_CLIENT_CHECKER'] }), 'CREATE_CLIENT')).to.equal(true);
    expect(canCheck(principal({ permissions: ['CREATE_CLIENT'] }), 'CREATE_CLIENT')).to.equal(false);
    expect(canCheck(principal({ permissions: ['UPDATE_CLIENT_CHECKER'] }), 'CREATE_CLIENT')).to.equal(false);
    expect(canCheck(principal({ permissions: ['CHECKER_SUPER_USER'] }), 'CREATE_CLIENT')).to.equal(true);
    expect(canCheck(principal({ permissions: ['ALL_FUNCTIONS'] }), 'CREATE_CLIENT')).to.equal(true);
    expect(canCheck(principal({ tenantKey: null, actorType: 'PLATFORM', permissions: ['ALL_FUNCTIONS'] }), 'CREATE_CLIENT')).to.equal(false);
  });

  it('takes the TTL from tenant config, 72 hours by default (BR-PLT-04)', function () {
    expect(ttlHours({})).to.equal(72);
    expect(ttlHours({ makerCheckerTtlHours: 24 })).to.equal(24);
    expect(ttlHours({ makerCheckerTtlHours: -1 })).to.equal(72);
    expect(ttlHours({ makerCheckerTtlHours: '24' })).to.equal(72);
  });

  it('reads inbox date filters as wall-clock time in the tenant timezone', function () {
    expect(instantIn('Africa/Lagos', '2026-12-09 10:00:00')?.toISOString()).to.equal('2026-12-09T09:00:00.000Z');
    expect(instantIn('Africa/Lagos', '2026-12-09')?.toISOString()).to.equal('2026-12-08T23:00:00.000Z');
    expect(instantIn('America/New_York', '2026-07-01T12:00')?.toISOString()).to.equal('2026-07-01T16:00:00.000Z');
    expect(instantIn('UTC', '2026-12-09T10:00:00+01:00')?.toISOString()).to.equal('2026-12-09T09:00:00.000Z');
    expect(instantIn('UTC', '2026-02-30')).to.equal(undefined);
    expect(instantIn('UTC', '2026-12-09 24:00:00')).to.equal(undefined);
    expect(instantIn('UTC', 'yesterday')).to.equal(undefined);
  });
});

describe('platform/maker-checker (P1)', function () {
  const probe: Probe = { runs: 0 };
  const registry = widgetRegistry(probe);
  const bus = new CommandBus(registry);
  const pool = () => getPool();

  const maker = principal({ actorId: 'maker', permissions: ['CREATE_CLIENT', 'REPAYMENT_LOAN'] });
  const checker = principal({ actorId: 'checker', permissions: ['CREATE_CLIENT_CHECKER', 'REPAYMENT_LOAN_CHECKER'] });

  async function setPolicy(code: string, enabled: boolean, threshold?: [string, string]): Promise<void> {
    await pool().query(
      `INSERT INTO t_alpha.maker_checker_config (permission_code, enabled, threshold_amount, threshold_currency) VALUES ($1, $2, $3, $4)
       ON CONFLICT (permission_code) DO UPDATE SET enabled = EXCLUDED.enabled, threshold_amount = EXCLUDED.threshold_amount,
         threshold_currency = EXCLUDED.threshold_currency`,
      [code, enabled, threshold?.[0] ?? null, threshold?.[1] ?? null]
    );
  }

  async function request(id: number): Promise<Record<string, unknown>> {
    const { rows } = await pool().query('SELECT * FROM t_alpha.maker_checker_request WHERE command_id = $1', [id]);
    return rows[0] as Record<string, unknown>;
  }

  async function logRow(id: number): Promise<Record<string, unknown>> {
    const { rows } = await pool().query('SELECT * FROM t_alpha.command_log WHERE id = $1', [id]);
    return rows[0] as Record<string, unknown>;
  }

  async function events(auditId: number): Promise<string[]> {
    const { rows } = await pool().query<{ type: string }>(
      "SELECT type FROM t_alpha.outbox_event WHERE aggregate_type = 'makerchecker' AND aggregate_id = $1 ORDER BY id",
      [auditId]
    );
    return rows.map((r) => r.type);
  }

  async function widgets(name: string): Promise<number> {
    const { rows } = await pool().query<{ n: number }>('SELECT count(*)::int AS n FROM t_alpha.widget WHERE name = $1', [name]);
    return rows[0].n;
  }

  async function hold(name: string, by = maker, extra: object = {}): Promise<number> {
    const out = await bus.execute('CREATE_WIDGET', { name, ...extra }, { principal: by });
    expect(out.pending).to.equal(true);
    return out.commandId!;
  }

  before(async function () {
    await ensureTestDatabase();
    await dropAppSchemas(pool());
    await migratePlatform();
    tenantDirectory.invalidate();
    await provisionTenant({ key: 'alpha', name: 'Alpha' });
    await createWidgetTable(pool());
    // The maker's grants as approval reads them: maker holds everything, maker2 only repayments.
    const role = async (name: string, permission: string, who: string) => {
      const { rows } = await pool().query<{ id: string }>('INSERT INTO t_alpha.role (name) VALUES ($1) RETURNING id', [name]);
      await pool().query('INSERT INTO t_alpha.role_permission VALUES ($1, $2)', [rows[0].id, permission]);
      await pool().query("INSERT INTO t_alpha.principal_role VALUES ('SERVICE', $1, $2)", [who, rows[0].id]);
      return Number(rows[0].id);
    };
    await role('MAKERS', 'ALL_FUNCTIONS', 'maker');
    await role('REPAYERS', 'REPAYMENT_LOAN', 'maker2');
  });

  beforeEach(async function () {
    probe.runs = 0;
    invalidateGrants();
    await pool().query('DELETE FROM t_alpha.maker_checker_config');
    await pool().query('DELETE FROM t_alpha.transaction_limit');
  });

  after(async function () {
    await dropAppSchemas(pool());
    await closeSequelize();
    await closePools();
  });

  it('runs commands at once while maker-checker is off for their permission', async function () {
    await setPolicy('CREATE_CLIENT', false);
    const out = await bus.execute('CREATE_WIDGET', { name: 'mc-off' }, { principal: maker });
    expect(out.pending).to.equal(undefined);
    expect(await widgets('mc-off')).to.equal(1);
  });

  it('holds an enabled command: validated, recorded, answered with its audit id, not run', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const out = await bus.execute('CREATE_WIDGET', { name: 'mc-held' }, { principal: maker, idempotencyKey: 'k-held' });
    expect(out.status).to.equal(200);
    expect(out.body).to.deep.equal({ commandId: out.commandId });
    expect(probe.runs).to.equal(0);
    expect(await widgets('mc-held')).to.equal(0);
    expect(await logRow(out.commandId!)).to.include({ status: 'PENDING_APPROVAL', actor_id: 'maker', type: 'CREATE_WIDGET' });
    const held = await request(out.commandId!);
    expect(held).to.include({ status: 'PENDING', maker_type: 'SERVICE', maker_id: 'maker', permission_code: 'CREATE_CLIENT' });
    expect(held.input).to.deep.equal({ name: 'mc-held' });
    expect((held.expires_at as Date).getTime() - (held.submitted_at as Date).getTime()).to.equal(72 * HOUR);
    expect(await events(out.commandId!)).to.deep.equal(['makerchecker.held']);

    // A retry with the same key replays the held answer; nothing is held twice.
    const again = await bus.execute('CREATE_WIDGET', { name: 'mc-held' }, { principal: maker, idempotencyKey: 'k-held' });
    expect(again).to.include({ servedFromCache: true, json: out.json });
    const { rows } = await pool().query("SELECT count(*)::int AS n FROM t_alpha.maker_checker_request WHERE input->>'name' = 'mc-held'");
    expect(rows[0].n).to.equal(1);
  });

  it('still validates before holding, and never holds platform principals', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const err = await rejection(bus.execute('CREATE_WIDGET', { name: '' }, { principal: maker }));
    expect(err.name).to.equal('CommandValidationError');
    const platform = principal({ actorType: 'PLATFORM', actorId: 'system:test', permissions: ['CREATE_CLIENT'] });
    const out = await bus.execute('CREATE_WIDGET', { name: 'mc-platform' }, { principal: platform });
    expect(out.pending).to.equal(undefined);
    expect(await widgets('mc-platform')).to.equal(1);
  });

  it('does not hold a principal granted CHECKER_SUPER_USER itself, but does hold ALL_FUNCTIONS', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const auto = await bus.execute('CREATE_WIDGET', { name: 'mc-super' }, { principal: principal({ actorId: 'robot', permissions: ['CREATE_CLIENT', 'CHECKER_SUPER_USER'] }) });
    expect(auto.pending).to.equal(undefined);
    expect(await widgets('mc-super')).to.equal(1);
    const admin = await bus.execute('CREATE_WIDGET', { name: 'mc-admin' }, { principal: principal({ actorId: 'admin', permissions: ['ALL_FUNCTIONS'] }) });
    expect(admin.pending).to.equal(true);
  });

  it('approval runs it as the maker, records maker and checker, and closes the entry (BR-PLT-03)', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const auditId = await hold('mc-approve');
    const out = await bus.approve(auditId, checker);
    expect(out.pending).to.equal(undefined);
    const body = out.body as { commandId: number; resourceId: number };
    expect(body.commandId).to.equal(auditId);
    expect(body.resourceId).to.be.a('number');
    expect(await widgets('mc-approve')).to.equal(1);

    const row = await logRow(out.commandId!);
    expect(row).to.include({ status: 'SUCCEEDED', actor_id: 'maker', maker_id: 'maker', checker_id: 'checker' });
    expect(Number(row.held_command_id)).to.equal(auditId);
    expect(row.approved_at).to.be.instanceOf(Date);
    expect(await request(auditId)).to.include({ status: 'APPROVED', checker_id: 'checker', checker_type: 'SERVICE' });
    expect(Number((await request(auditId)).outcome_command_id)).to.equal(out.commandId);
    expect(await events(auditId)).to.deep.equal(['makerchecker.held', 'makerchecker.approved']);

    const again = await rejection(bus.approve(auditId, checker));
    expect(again).to.be.instanceOf(DomainRuleError).and.to.include({ code: NOT_AWAITING_APPROVAL });
  });

  it('refuses the maker as checker, and checkers without the checker permission', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const auditId = await hold('mc-self', principal({ actorId: 'maker', permissions: ['ALL_FUNCTIONS'] }));
    const self = await rejection(bus.approve(auditId, principal({ actorId: 'maker', permissions: ['ALL_FUNCTIONS'] })));
    expect(self).to.be.instanceOf(DomainRuleError).and.to.include({ code: SAME_MAKER_CHECKER });
    const plain = await rejection(bus.approve(auditId, principal({ actorId: 'other', permissions: ['CREATE_CLIENT', 'UPDATE_CLIENT_CHECKER'] })));
    expect(plain).to.be.instanceOf(CommandNotPermittedError).and.to.include({ permission: 'CREATE_CLIENT_CHECKER' });
    const missing = await rejection(bus.approve(999_999, checker));
    expect(missing).to.be.instanceOf(MakerCheckerEntryNotFoundError);
    // A super user may check anything.
    const out = await bus.approve(auditId, principal({ actorId: 'super', permissions: ['CHECKER_SUPER_USER'] }));
    expect(await widgets('mc-self')).to.equal(1);
    expect(await logRow(out.commandId!)).to.include({ checker_id: 'super' });
  });

  it('re-validates on approval: a failure closes the entry as FAILED and tells the checker why', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const auditId = await hold('mc-fail', maker, { fail: true });
    const err = (await rejection(bus.approve(auditId, checker))) as Error & { status?: number };
    expect(err.status).to.equal(403);
    expect(await widgets('mc-fail')).to.equal(0);
    const entry = await request(auditId);
    expect(entry).to.include({ status: 'FAILED', checker_id: 'checker' });
    expect(await logRow(Number(entry.outcome_command_id))).to.include({ status: 'FAILED', maker_id: 'maker', checker_id: 'checker' });
    expect(await events(auditId)).to.deep.equal(['makerchecker.held', 'makerchecker.failed']);

    // The maker's permission is read again at approval: maker2 holds REPAYMENT_LOAN only.
    const revoked = await hold('mc-revoked', principal({ actorId: 'maker2', permissions: ['CREATE_CLIENT'] }));
    const denied = await rejection(bus.approve(revoked, checker));
    expect(denied).to.be.instanceOf(CommandNotPermittedError);
    expect(await request(revoked)).to.include({ status: 'FAILED' });
    expect(await widgets('mc-revoked')).to.equal(0);
  });

  it('rejects, and lets the maker withdraw; both stay in the command log', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const rejected = await hold('mc-reject');
    expect(await rejectRequest('alpha', rejected, checker, new Date())).to.equal(rejected);
    const r = await request(rejected);
    expect(r).to.include({ status: 'REJECTED', checker_id: 'checker' });
    const rejectedRow = await logRow(Number(r.outcome_command_id));
    expect(rejectedRow).to.include({ status: 'REJECTED', actor_id: 'checker', maker_id: 'maker', checker_id: 'checker' });
    expect(rejectedRow.error).to.include({ code: 'error.msg.makerchecker.rejected' });
    expect(await events(rejected)).to.deep.equal(['makerchecker.held', 'makerchecker.rejected']);
    const selfReject = await hold('mc-self-reject');
    expect(await rejection(rejectRequest('alpha', selfReject, principal({ actorId: 'maker', permissions: ['CHECKER_SUPER_USER'] }), new Date())))
      .to.be.instanceOf(DomainRuleError)
      .and.to.include({ code: SAME_MAKER_CHECKER });

    const withdrawn = await hold('mc-withdraw');
    const stranger = principal({ actorId: 'stranger', permissions: ['CREATE_CLIENT'] });
    expect(await rejection(deleteRequest('alpha', withdrawn, stranger, new Date()))).to.be.instanceOf(CommandNotPermittedError);
    expect(await deleteRequest('alpha', withdrawn, maker, new Date())).to.equal(withdrawn);
    const w = await request(withdrawn);
    expect(w).to.include({ status: 'DELETED', checker_id: 'maker' });
    expect((await logRow(Number(w.outcome_command_id))).error).to.include({ code: 'error.msg.makerchecker.deleted' });
    expect(await widgets('mc-reject')).to.equal(0);
    expect(await widgets('mc-withdraw')).to.equal(0);
  });

  it('expires entries past their TTL (BR-PLT-04): swept, or on an attempt to decide them', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const past = new CommandBus(registry, { now: () => new Date(Date.now() - 73 * HOUR) });
    const swept = (await past.execute('CREATE_WIDGET', { name: 'mc-old-1' }, { principal: maker })).commandId!;
    const touched = (await past.execute('CREATE_WIDGET', { name: 'mc-old-2' }, { principal: maker })).commandId!;
    const fresh = await hold('mc-fresh');

    // Overdue entries are not in the inbox even before the sweep.
    const inbox = await withTenantTx('alpha', (tx) => listCheckable(tx, checker, new Date()));
    expect(inbox.map((e) => e.commandId)).to.include(fresh).and.not.include(swept);

    const err = await rejection(bus.approve(touched, checker));
    expect(err).to.be.instanceOf(DomainRuleError).and.to.include({ code: ENTRY_EXPIRED });
    expect(await request(touched)).to.include({ status: 'EXPIRED' });

    expect(await expireRequests('alpha', new Date())).to.equal(1);
    const e = await request(swept);
    expect(e).to.include({ status: 'EXPIRED', checker_id: null });
    expect(await logRow(Number(e.outcome_command_id))).to.include({ status: 'EXPIRED', actor_type: 'PLATFORM' });
    expect(await events(swept)).to.deep.equal(['makerchecker.held', 'makerchecker.expired']);
    expect(await request(fresh)).to.include({ status: 'PENDING' });
    expect(await expireRequests('alpha', new Date())).to.equal(0);
    expect(await widgets('mc-old-1')).to.equal(0);
  });

  it('holds amounts above a threshold, or in another currency, and runs the rest', async function () {
    await setPolicy('REPAYMENT_LOAN', true, ['1000', 'NGN']);
    const small = await bus.execute('PAY_WIDGET', { widget: 'mc-pay', amount: 1000 }, { principal: maker, idempotencyKey: 't1' });
    expect(small.pending).to.equal(undefined);
    const large = await bus.execute('PAY_WIDGET', { widget: 'mc-pay', amount: 1000.5 }, { principal: maker, idempotencyKey: 't2' });
    expect(large.pending).to.equal(true);
    const usd = await bus.execute('PAY_WIDGET', { widget: 'mc-pay', amount: 1, currency: 'USD' }, { principal: maker, idempotencyKey: 't3' });
    expect(usd.pending).to.equal(true);
    expect(await logRow(large.commandId!)).to.include({ amount: '1000.500000', currency: 'NGN' });
  });

  it('routes a command over a transaction limit to a checker when its permission has maker-checker (FR-PLT-11)', async function () {
    const { rows } = await pool().query<{ id: string }>("INSERT INTO t_alpha.role (name) VALUES ('LIMITED') RETURNING id");
    const roleId = Number(rows[0].id);
    await pool().query("INSERT INTO t_alpha.transaction_limit VALUES ($1, 'REPAYMENT_LOAN', 'NGN', 100, NULL)", [roleId]);
    const limited = principal({ actorId: 'maker', permissions: ['REPAYMENT_LOAN'], roles: [{ id: roleId, name: 'LIMITED', description: null }] });

    // Without maker-checker the limit refuses, as in S8.
    const refused = await rejection(bus.execute('PAY_WIDGET', { widget: 'mc-limit', amount: 500 }, { principal: limited, idempotencyKey: 'l1' }));
    expect(refused).to.be.instanceOf(TransactionLimitExceededError);

    // With it (and the amount under the threshold) the command is held instead; approval skips the limit.
    await setPolicy('REPAYMENT_LOAN', true, ['1000', 'NGN']);
    const held = await bus.execute('PAY_WIDGET', { widget: 'mc-limit', amount: 500 }, { principal: limited, idempotencyKey: 'l2' });
    expect(held.pending).to.equal(true);
    const approved = await bus.approve(held.commandId!, checker);
    expect(await logRow(approved.commandId!)).to.include({ status: 'SUCCEEDED', amount: '500.000000', actor_id: 'maker' });
    await pool().query('DELETE FROM t_alpha.role WHERE id = $1', [roleId]);
  });

  it('runs a held command once when two checkers approve at the same time', async function () {
    await setPolicy('CREATE_CLIENT', true);
    const auditId = await hold('mc-race');
    const results = await Promise.allSettled([
      bus.approve(auditId, checker),
      bus.approve(auditId, principal({ actorId: 'checker2', permissions: ['CHECKER_SUPER_USER'] }))
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).to.have.length(1);
    const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(failed.reason).to.be.instanceOf(DomainRuleError).and.to.include({ code: NOT_AWAITING_APPROVAL });
    expect(await widgets('mc-race')).to.equal(1);
  });

  it('lists only what the caller may check, with filters', async function () {
    await setPolicy('CREATE_CLIENT', true);
    await setPolicy('REPAYMENT_LOAN', true);
    const create = await hold('mc-list');
    const pay = (await bus.execute('PAY_WIDGET', { widget: 'mc-list', amount: 5 }, { principal: maker, idempotencyKey: 'list-1' })).commandId!;
    const now = new Date();
    const list = (p = checker, filter = {}) => withTenantTx('alpha', (tx) => listCheckable(tx, p, now, filter)).then((l) => l.map((e) => e.commandId));

    expect(await list()).to.include.members([create, pay]);
    expect(await list(principal({ actorId: 'c', permissions: ['REPAYMENT_LOAN_CHECKER'] }))).to.include(pay).and.not.include(create);
    expect(await list(principal({ actorId: 'c', permissions: ['READ_MAKERCHECKER'] }))).to.deep.equal([]);
    expect(await list(checker, { actionName: 'REPAYMENT', entityName: 'LOAN' })).to.include(pay).and.not.include(create);
    expect(await list(checker, { makerId: 'nobody' })).to.deep.equal([]);
    expect(await list(checker, { from: new Date(now.getTime() + HOUR) })).to.deep.equal([]);
    const [entry] = await withTenantTx('alpha', (tx) => listCheckable(tx, checker, now, { actionName: 'CREATE', entityName: 'CLIENT' }));
    expect(entry).to.include({ actionName: 'CREATE', entityName: 'CLIENT', makerId: 'maker', type: 'CREATE_WIDGET' });
  });

  describe('the database holds the rules too', function () {
    it('allows maker-checker only for maker-checkable permissions', async function () {
      const err = await rejection(setPolicy('READ_CLIENT', true));
      expect(err.message).to.match(/cannot be held for approval/);
    });

    it('never reopens or rewrites a decided entry, and the tenant role cannot delete entries', async function () {
      await setPolicy('CREATE_CLIENT', true);
      const auditId = await hold('mc-locked');
      await rejectRequest('alpha', auditId, checker, new Date());
      const reopen = await rejection(pool().query("UPDATE t_alpha.maker_checker_request SET status = 'PENDING', decided_at = NULL, outcome_command_id = NULL WHERE command_id = $1", [auditId]));
      expect(reopen.message).to.match(/already REJECTED/);
      const del = await rejection(withTenantTx('alpha', (tx) => tx.execute('DELETE FROM maker_checker_request WHERE command_id = $1', [auditId])));
      expect(del.message).to.match(/permission denied/);
    });

    it('keeps the command log chain whole through holds and decisions', async function () {
      const result = await verifyCommandChain('alpha');
      expect(result.ok, JSON.stringify(result.broken)).to.equal(true);
      expect(result.checked).to.be.greaterThan(10);
    });
  });
});
