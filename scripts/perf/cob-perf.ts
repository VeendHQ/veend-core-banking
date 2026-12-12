/**
 * Close-of-business performance run (05-modules/cob-jobs.md §13: "1M synthetic loans, 30-minute target";
 * overview §5: "All tenants' COB completes in under 30 min for 1M active loans").
 *
 *   npx tsx scripts/perf/cob-perf.ts --loans 1000000 --workers 4 --concurrency 6 [--days 4] [--keep]
 *
 * In its own database (PERF_DATABASE_URL, default postgres://localhost:5432/fineract_mod_perf; roles
 * prefixed fmperf_), it:
 *
 * 1. provisions tenant `perf` and books five template loans through the real API (/batches), in the states
 *    a portfolio holds: cash, accrual-periodic with NPA at 1 day and interest in suspense, accrual-upfront
 *    with an overdue penalty, and two that paid their first instalment early;
 * 2. clones them in SQL up to --loans (accounts, balances, schedule, transactions, journal entries and
 *    lines, gl_balance), so every copy is what booking it would have written;
 * 3. moves the business date to the first due date and runs COB for --days dates in a row: the accrual
 *    catch-up, the due date (due events, arrears and delinquency tags for 3 loans in 5), the NPA move to
 *    suspense, and overdue penalties. Each run is started as the clock does (START_COB) and worked by
 *    --workers processes with --concurrency claim loops each, as several clock or worker processes would;
 * 4. prints per-run timings (start/partitioning, items, closing steps) and checks: no failed items, no
 *    integrity holds, a zero trial balance.
 *
 * `worker` is the subcommand the run forks; it is not meant to be called by hand.
 */

import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as dotenvConfig } from 'dotenv';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const TENANT = 'perf';

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const value = Number(process.argv[i + 1]);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} must be a positive integer`);
  return value;
}

const flag = (name: string) => process.argv.includes(`--${name}`);
const LOANS = arg('loans', 10_000);
const WORKERS = arg('workers', 4);
const CONCURRENCY = arg('concurrency', 6);
const DAYS = Math.min(arg('days', 4), 4);

// Environment before any application module is loaded.
dotenvConfig({ path: resolve(ROOT, '.env.test') });
process.env.NODE_ENV = 'test';
process.env.MONGO_ENABLED = 'false';
process.env.LOG_LEVEL = process.env.LOG_LEVEL ?? 'warn';
process.env.DATABASE_URL = process.env.PERF_DATABASE_URL ?? 'postgres://localhost:5432/fineract_mod_perf';
process.env.DB_ROLE_PREFIX = 'fmperf_';
process.env.DB_POOL_MAX = String(CONCURRENCY + 4);

const seconds = (ms: number) => Math.round(ms / 100) / 10;

async function worker(cobDate: string): Promise<void> {
  const { installCob } = await import('../../src/jobs/cob.js');
  const { profileNamed } = await import('../../src/config/profiles.js');
  const { CobRunner } = await import('../../src/platform/cob/index.js');
  const { closePools } = await import('../../src/platform/db/pg.js');
  await installCob(profileNamed('bank'));
  // PERF_PROFILE=1: time each step (wall time inside the item's transaction, summed over this worker's items).
  const profile = new Map<string, { ms: number; n: number }>();
  if (process.env.PERF_PROFILE === '1') {
    const { cobRegistry } = await import('../../src/platform/cob/index.js');
    for (const target of cobRegistry.targets()) {
      for (const step of cobRegistry.steps(target.name)) {
        const run = step.run.bind(step);
        (step as { run: typeof step.run }).run = async (ctx) => {
          const t = performance.now();
          try {
            await run(ctx);
          } finally {
            const entry = profile.get(step.name) ?? { ms: 0, n: 0 };
            entry.ms += performance.now() - t;
            entry.n += 1;
            profile.set(step.name, entry);
          }
        };
      }
    }
  }
  // PERF_PROFILE=1 also counts the statements sent, by their first words, to show where round trips go.
  const statements = new Map<string, number>();
  if (process.env.PERF_PROFILE === '1') {
    // Every statement reaches a node-postgres client, through Sequelize or straight from a transaction.
    const { Client } = (await import('pg')).default;
    const query = Client.prototype.query as (...args: unknown[]) => unknown;
    (Client.prototype as unknown as { query: unknown }).query = function (this: unknown, sql: unknown, ...rest: unknown[]) {
      const text = typeof sql === 'string' ? sql : String((sql as { text?: string })?.text ?? sql);
      const key = text.replace(/\s+/g, ' ').trim().slice(0, 70);
      statements.set(key, (statements.get(key) ?? 0) + 1);
      return query.call(this, sql, ...rest);
    };
  }
  const started = performance.now();
  const run = await new CobRunner({ concurrency: CONCURRENCY }).process(TENANT, cobDate);
  const steps = Object.fromEntries([...profile].map(([name, v]) => [name, { totalS: seconds(v.ms), avgMs: Math.round((v.ms / Math.max(1, v.n)) * 10) / 10, n: v.n }]));
  const total = [...statements.values()].reduce((a, b) => a + b, 0);
  const top = Object.fromEntries([...statements].sort((a, b) => b[1] - a[1]).slice(0, 40));
  process.stdout.write(
    JSON.stringify({ worker: process.pid, status: run.status, wallS: seconds(performance.now() - started), ...(profile.size ? { steps, statements: total, top } : {}) }) + '\n'
  );
  await closePools();
}

async function main(): Promise<void> {
  const pg = (await import('pg')).default;
  const express = (await import('express')).default;
  const { createFineractRouter } = await import('../../src/api/fineract/router.js');
  const { principal } = await import('../../test/platform/commands/fixtures.js');
  const { installCob } = await import('../../src/jobs/cob.js');
  const { profileNamed } = await import('../../src/config/profiles.js');
  const { commandBus } = await import('../../src/platform/commands/bus.js');
  const { cobPrincipal, findRun } = await import('../../src/platform/cob/index.js');
  const { readBusinessDates } = await import('../../src/platform/business-date/index.js');
  const { closePools, getPool } = await import('../../src/platform/db/pg.js');
  const { migratePlatform } = await import('../../src/platform/db/migrator.js');
  const { closeSequelize } = await import('../../src/platform/db/sequelize.js');
  const { provisionTenant } = await import('../../src/platform/tenancy/provisioner.js');
  const { tenantDirectory } = await import('../../src/platform/tenancy/registry.js');
  const { schemaForTenant } = await import('../../src/platform/tenancy/tenant-key.js');
  const { withTenantTx } = await import('../../src/platform/tx/index.js');
  const config = (await import('../../src/config/index.js')).default;

  // A fresh perf database.
  const url = new URL(process.env.DATABASE_URL!);
  const dbName = url.pathname.slice(1);
  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  if (!(await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName])).rowCount) await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();
  const pool = getPool();
  for (const { schema_name } of (await pool.query<{ schema_name: string }>("SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'platform' OR schema_name LIKE 't\\_%'")).rows) {
    await pool.query(`DROP SCHEMA "${schema_name}" CASCADE`);
  }
  if (!config.database.rolePrefix.startsWith('fmperf_')) throw new Error('refusing to drop roles outside the perf prefix');
  for (const { rolname } of (await pool.query<{ rolname: string }>("SELECT rolname FROM pg_roles WHERE starts_with(rolname, 'fmperf_t_')")).rows) {
    await pool.query(`DROP ROLE "${rolname}"`);
  }
  await migratePlatform();
  tenantDirectory.invalidate();
  await installCob(profileNamed('bank'));
  await provisionTenant({ key: TENANT, name: 'COB performance' });

  // The API in process, with a caller that holds every permission and skips maker-checker.
  const app = express()
    .use(express.json({ limit: '10mb' }))
    .use(
      '/fineract-provider',
      createFineractRouter({
        authenticator: (req, _res, next) => {
          const platform = req.get('X-Perf-Platform') === 'yes';
          req.principal = principal({
            tenantKey: TENANT,
            actorType: platform ? 'PLATFORM' : 'SERVICE',
            actorId: 'perf',
            permissions: platform ? ['UPDATE_BUSINESS_DATE', 'PLATFORM_ADMIN'] : ['ALL_FUNCTIONS', 'CHECKER_SUPER_USER'],
            via: 'BASIC'
          });
          next();
        }
      })
    );
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as { port: number }).port;
  const call = async (method: string, path: string, body?: unknown, platform = false) => {
    const res = await fetch(`http://127.0.0.1:${port}/fineract-provider/api/v1${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'Fineract-Platform-TenantId': TENANT, ...(platform ? { 'X-Perf-Platform': 'yes' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    const json = (await res.json().catch(() => undefined)) as Record<string, unknown>;
    if (res.status !== 200) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json)}`);
    return json;
  };

  const dated = { dateFormat: 'yyyy-MM-dd', locale: 'en' };
  const today = (await withTenantTx(TENANT, (tx) => readBusinessDates(tx))).business;
  const addDays = (iso: string, days: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  // Products: cash; accrual-periodic with NPA after 1 day and interest in suspense; accrual-upfront with an overdue penalty.
  const mappings = {
    fundSourceAccountId: 5, loanPortfolioAccountId: 9, interestOnLoanAccountId: 30, incomeFromFeeAccountId: 32, incomeFromPenaltyAccountId: 31, writeOffAccountId: 24,
    overpaymentLiabilityAccountId: 19, transfersInSuspenseAccountId: 8, incomeFromRecoveryAccountId: 33
  };
  const receivables = { receivableInterestAccountId: 6, receivableFeeAccountId: 10, receivablePenaltyAccountId: 7 };
  const late = (await call('POST', '/charges', {
    name: 'Late payment', chargeAppliesTo: 1, currencyCode: 'NGN', chargeTimeType: 9, chargeCalculationType: 1, chargePaymentMode: 0, penalty: true, active: true, amount: 1000, locale: 'en'
  })).resourceId as number;
  const product = async (name: string, shortName: string, accountingRule: number, extra: object) =>
    (await call('POST', '/loanproducts', {
      name, shortName, currencyCode: 'NGN', digitsAfterDecimal: 2, inMultiplesOf: 0, principal: 90000, numberOfRepayments: 3, repaymentEvery: 1, repaymentFrequencyType: 2,
      interestRatePerPeriod: 5, interestRateFrequencyType: 2, interestType: 1, amortizationType: 1, interestCalculationPeriodType: 1,
      transactionProcessingStrategyCode: 'mifos-standard-strategy', accountingRule, ...mappings, ...extra, locale: 'en'
    })).resourceId as number;
  const cash = await product('Cash monthly', 'CSH', 2, {});
  const periodic = await product('Periodic NPA', 'PNP', 3, { ...receivables, overdueDaysForNPA: 1, interestInSuspenseAccountId: 36 });
  const upfront = await product('Upfront penalty', 'UPP', 4, { ...receivables, charges: [{ id: late }] });

  const clients: number[] = [];
  for (let i = 0; i < 5; i++) {
    clients.push((await call('POST', '/clients', { firstname: 'Perf', lastname: `Borrower${i}`, officeId: 1, legalFormId: 1, active: true, activationDate: today, ...dated })).clientId as number);
  }
  const book = async (productId: number, clientId: number) => {
    const application = {
      productId, clientId, loanType: 'individual', principal: 90000, loanTermFrequency: 3, loanTermFrequencyType: 2, numberOfRepayments: 3, repaymentEvery: 1,
      repaymentFrequencyType: 2, interestRatePerPeriod: 5, amortizationType: 1, interestType: 1, interestCalculationPeriodType: 1, expectedDisbursementDate: today,
      submittedOnDate: today, transactionProcessingStrategyCode: 'mifos-standard-strategy', ...dated
    };
    const items = [
      { requestId: 1, method: 'POST', relativeUrl: 'loans', body: JSON.stringify(application) },
      { requestId: 2, reference: 1, method: 'POST', relativeUrl: 'loans/$.loanId?command=approve', body: JSON.stringify({ approvedOnDate: today, ...dated }) },
      { requestId: 3, reference: 2, method: 'POST', relativeUrl: 'loans/$.loanId?command=disburse', body: JSON.stringify({ actualDisbursementDate: today, paymentTypeId: 1, ...dated }) }
    ];
    const results = (await call('POST', '/batches?enclosingTransaction=true', items)) as unknown as Array<{ statusCode: number; body: string }>;
    if (results.some((r) => r.statusCode !== 200)) throw new Error(JSON.stringify(results));
    return (JSON.parse(results[0]!.body) as { loanId: number }).loanId;
  };
  const templates = [
    await book(cash, clients[0]!),
    await book(periodic, clients[1]!),
    await book(upfront, clients[2]!),
    await book(periodic, clients[3]!),
    await book(cash, clients[4]!)
  ];
  for (const id of templates.slice(3)) {
    await call('POST', `/loans/${id}/transactions?command=repayment`, { transactionDate: today, transactionAmount: 34500, paymentTypeId: 1, ...dated });
  }
  const loanView = (await call('GET', `/loans/${templates[0]}?associations=repaymentSchedule`)) as { repaymentSchedule: { periods: Array<{ period?: number; dueDate: number[] }> } };
  const [y, m, d] = loanView.repaymentSchedule.periods.find((p) => p.period === 1)!.dueDate;
  const firstDue = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  // Clone the templates up to LOANS loans.
  const core = schemaForTenant(TENANT);
  const lending = `${core}__lending`;
  const kernel = `${core}__kernel`;
  const copies = Math.ceil(LOANS / templates.length) - 1;
  const cloneStart = performance.now();
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query('SET statement_timeout = 0');
  await c.query('BEGIN');
  await c.query(`SET LOCAL search_path = "${lending}", "${kernel}", "${core}"`);
  // The copies are of balanced, checked loans: no triggers (the per-line GL balance trigger would update
  // the same stripe rows a million times in this one transaction); gl_balance is summed once below.
  await c.query("SET LOCAL session_replication_role = 'replica'");
  await c.query(`CREATE TEMP TABLE clone_loan ON COMMIT DROP AS
    SELECT t.src, g AS copy, nextval('financial_account_loan_id_seq') AS dst
      FROM unnest($1::bigint[]) AS t (src), generate_series(1, $2::int) AS g`, [templates, copies]);
  await c.query('CREATE INDEX ON clone_loan (src, copy)');
  await c.query(`CREATE TEMP TABLE clone_txn ON COMMIT DROP AS
    SELECT t.id AS src, cl.copy, cl.dst AS loan, nextval(pg_get_serial_sequence('loan_transaction', 'id')) AS dst
      FROM loan_transaction t JOIN clone_loan cl ON cl.src = t.loan_id`);
  await c.query(`CREATE TEMP TABLE clone_entry ON COMMIT DROP AS
    SELECT e.id AS src, cl.copy, cl.dst AS loan, nextval(pg_get_serial_sequence('journal_entry', 'id')) AS dst
      FROM journal_entry e JOIN (SELECT DISTINCT entry_id, loan_id FROM journal_line WHERE loan_id = ANY($1::bigint[])) l ON l.entry_id = e.id
      JOIN clone_loan cl ON cl.src = l.loan_id`, [templates]);
  /** Copy every column of a table, with some replaced by expressions (alias `x` is the source row). */
  const columnsOf = async (schema: string, table: string) =>
    (await c.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND is_generated = 'NEVER' ORDER BY ordinal_position",
      [schema, table]
    )).rows.map((r) => r.column_name);
  const copyList = async (schema: string, table: string, overrides: Record<string, string>, skip: readonly string[] = []) => {
    const columns = (await columnsOf(schema, table)).filter((col) => !skip.includes(col));
    return { into: columns.map((col) => `"${col}"`).join(', '), select: columns.map((col) => overrides[col] ?? `x."${col}"`).join(', ') };
  };
  const account = await copyList(kernel, 'financial_account', { id: 'cl.dst', account_no: "lpad(cl.dst::text, 9, '0')", external_id: 'NULL' }, ['created_at', 'updated_at']);
  await c.query(`INSERT INTO financial_account (${account.into}) SELECT ${account.select}
      FROM financial_account x JOIN clone_loan cl ON x.id_space = 'LOAN' AND x.id = cl.src`);
  await c.query(`INSERT INTO account_balance (id_space, account_id, component, amount)
    SELECT b.id_space, cl.dst, b.component, b.amount FROM account_balance b JOIN clone_loan cl ON b.id_space = 'LOAN' AND b.account_id = cl.src`);
  await c.query(`INSERT INTO account_status_history (id_space, account_id, from_status, to_status, transition, on_date, command_id, created_by)
    SELECT h.id_space, cl.dst, h.from_status, h.to_status, h.transition, h.on_date, h.command_id, h.created_by
      FROM account_status_history h JOIN clone_loan cl ON h.id_space = 'LOAN' AND h.account_id = cl.src`);
  const loanColumns = (await c.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'loan' AND column_name <> 'id' ORDER BY ordinal_position", [lending]
  )).rows.map((r) => `"${r.column_name}"`);
  await c.query(`INSERT INTO loan (id, ${loanColumns.join(', ')}) SELECT cl.dst, ${loanColumns.map((col) => `l.${col}`).join(', ')} FROM loan l JOIN clone_loan cl ON cl.src = l.id`);
  const instColumns = (await c.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'loan_installment' AND column_name <> 'loan_id' ORDER BY ordinal_position", [lending]
  )).rows.map((r) => `"${r.column_name}"`);
  await c.query(`INSERT INTO loan_installment (loan_id, ${instColumns.join(', ')}) SELECT cl.dst, ${instColumns.map((col) => `i.${col}`).join(', ')}
    FROM loan_installment i JOIN clone_loan cl ON cl.src = i.loan_id`);
  const txnColumns = (await c.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'loan_transaction' AND column_name NOT IN ('id', 'loan_id') ORDER BY ordinal_position", [lending]
  )).rows.map((r) => `"${r.column_name}"`);
  await c.query(`INSERT INTO loan_transaction (id, loan_id, ${txnColumns.join(', ')}) SELECT ct.dst, ct.loan, ${txnColumns.map((col) => `t.${col}`).join(', ')}
    FROM loan_transaction t JOIN clone_txn ct ON ct.src = t.id`);
  const entry = await copyList(kernel, 'journal_entry', {
    id: 'ce.dst',
    transaction_ref: "CASE WHEN x.source_type = 'LOAN_TRANSACTION' THEN 'L' || ct.dst WHEN x.source_id = cl.src THEN x.source_type || '-' || ce.loan ELSE x.transaction_ref END",
    source_id: "CASE WHEN x.source_type = 'LOAN_TRANSACTION' THEN ct.dst WHEN x.source_id = cl.src THEN ce.loan ELSE x.source_id END",
    reverses_entry_id: 'NULL'
  }, ['created_at']);
  await c.query(`INSERT INTO journal_entry (${entry.into}) SELECT ${entry.select}
      FROM journal_entry x JOIN clone_entry ce ON ce.src = x.id
      JOIN clone_loan cl ON cl.dst = ce.loan
      LEFT JOIN clone_txn ct ON x.source_type = 'LOAN_TRANSACTION' AND ct.src = x.source_id AND ct.copy = ce.copy`);
  const line = await copyList(kernel, 'journal_line', { entry_id: 'ce.dst', loan_id: 'CASE WHEN x.loan_id IS NULL THEN NULL ELSE ce.loan END' }, ['id']);
  await c.query(`INSERT INTO journal_line (${line.into}) SELECT ${line.select} FROM journal_line x JOIN clone_entry ce ON ce.src = x.entry_id`);
  await c.query(`INSERT INTO gl_balance (gl_account_id, office_id, currency_code, stripe, balance)
    SELECT l.gl_account_id, e.office_id, e.currency_code, 0, sum(l.debit - l.credit)
      FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN clone_entry ce ON ce.dst = e.id
     GROUP BY l.gl_account_id, e.office_id, e.currency_code
    ON CONFLICT (gl_account_id, office_id, currency_code, stripe) DO UPDATE SET balance = gl_balance.balance + EXCLUDED.balance`);
  await c.query('COMMIT');
  await c.query(`ANALYZE`);
  const [{ n: loanCount }] = (await c.query<{ n: string }>(`SELECT count(*) AS n FROM "${lending}".loan`)).rows;
  const cloneMs = performance.now() - cloneStart;
  console.log(`seeded ${loanCount} loans (${templates.length} templates booked through the API, cloned in ${seconds(cloneMs)} s)`);

  // COB for DAYS dates in a row from the day before the first due date.
  const results: Array<Record<string, unknown>> = [];
  for (let day = 0; day < DAYS; day++) {
    const business = addDays(firstDue, day);
    await call('POST', '/businessdate', { type: 'BUSINESS_DATE', date: business, ...dated }, true);
    const cobDate = addDays(business, -1);
    const t0 = performance.now();
    await commandBus.execute('START_COB', { cobDate }, { principal: cobPrincipal(TENANT), idempotencyKey: `perf-start-${cobDate}` });
    const t1 = performance.now();
    await Promise.all(
      Array.from({ length: WORKERS }, () =>
        new Promise<void>((done, fail) => {
          // PERF_CPU_PROF=<dir>: each worker writes a V8 CPU profile there (open in Chrome DevTools).
          const prof = process.env.PERF_CPU_PROF ? ['--cpu-prof', `--cpu-prof-dir=${process.env.PERF_CPU_PROF}`] : [];
          const child = spawn(process.execPath, [...prof, '--import', 'tsx', fileURLToPath(import.meta.url), 'worker', cobDate, '--concurrency', String(CONCURRENCY)], {
            cwd: ROOT,
            env: process.env,
            stdio: ['ignore', 'inherit', 'inherit']
          });
          child.on('exit', (code) => (code === 0 ? done() : fail(new Error(`worker exited ${code}`))));
        })
      )
    );
    const t2 = performance.now();
    const run = await withTenantTx(TENANT, (tx) => findRun(tx, cobDate));
    const closing = run?.finishedAt ? await c.query<{ ms: string }>(
      `SELECT extract(epoch FROM finished_at - (SELECT max(finished_at) FROM "${core}".cob_partition WHERE run_id = $1)) * 1000 AS ms FROM "${core}".cob_run WHERE id = $1`, [run.id]
    ) : undefined;
    const counts = (await c.query<{ holds: string; tb: string; npa: string; penalties: string; gl_off: string }>(
      `SELECT (SELECT count(*) FROM "${lending}".loan WHERE integrity_hold) AS holds,
              (SELECT coalesce(sum(balance), 0) FROM "${kernel}".gl_balance) AS tb,
              -- GL accounts whose striped balance differs from the sum of their journal lines
              (SELECT count(*) FROM (SELECT gl_account_id, sum(balance) AS b FROM "${kernel}".gl_balance GROUP BY 1) g
                 FULL JOIN (SELECT gl_account_id, sum(debit - credit) AS b FROM "${kernel}".journal_line GROUP BY 1) l USING (gl_account_id)
                WHERE coalesce(g.b, 0) <> coalesce(l.b, 0)) AS gl_off,
              (SELECT count(*) FROM "${lending}".loan WHERE npa) AS npa,
              (SELECT count(*) FROM "${lending}".loan_overdue_charge) AS penalties`
    )).rows[0]!;
    const row = {
      cobDate,
      status: run?.status,
      items: run?.itemsTotal,
      failed: run?.itemsFailed,
      startS: seconds(t1 - t0),
      workS: seconds(t2 - t1),
      closingS: closing ? seconds(Number(closing.rows[0]!.ms)) : undefined,
      totalS: seconds(t2 - t0),
      loansPerSecond: run ? Math.round((run.itemsTotal / (t2 - t0)) * 1000) : undefined,
      integrityHolds: Number(counts.holds),
      trialBalance: Number(counts.tb),
      glAccountsOffLedger: Number(counts.gl_off),
      npaLoans: Number(counts.npa),
      penalties: Number(counts.penalties),
      stats: run?.stats
    };
    results.push(row);
    console.log(JSON.stringify(row));
  }

  const sizes = (await c.query<{ relname: string; size: string; rows: string }>(
    `SELECT c.relname, pg_size_pretty(pg_total_relation_size(c.oid)) AS size, c.reltuples::bigint AS rows
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ($1, $2, $3) AND c.relkind = 'r' ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 12`,
    [core, lending, kernel]
  )).rows;
  console.log(JSON.stringify({ loans: Number(loanCount), workers: WORKERS, concurrency: CONCURRENCY, cloneS: seconds(cloneMs), runs: results, largestTables: sizes }, null, 2));
  await c.end();
  server.close();
  if (!flag('keep')) {
    // Leave the data for inspection only when asked.
    for (const { schema_name } of (await pool.query<{ schema_name: string }>("SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'platform' OR schema_name LIKE 't\\_%'")).rows) {
      await pool.query(`DROP SCHEMA "${schema_name}" CASCADE`);
    }
  }
  await closeSequelize();
  await closePools();
}

// Exit explicitly: importing the application starts queue clients that would keep the process alive.
if (process.argv[2] === 'worker') {
  await worker(process.argv[3]!);
} else {
  await main();
}
process.exit(0);
