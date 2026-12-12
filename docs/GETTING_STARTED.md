# Getting Started

> **Fineract-Mod note (updated 2026-12-09):** this repository is the base of Fineract-Mod ([docs/blueprint](blueprint/README.md)). The code generator (`npm run generate`) is kept for MongoDB and API-backed services that hold non-financial data: generated services have no bulk update/delete-by-query endpoints and no search tags, and `--sql` is refused ([ADR-008 amendment](blueprint/04-target-architecture/adr/ADR-008-framework-hardening.md#amendment-2026-12-08-generator-kept-for-mongodb-and-api-services)), and list filters refuse MongoDB query operators. MCP needs a platform administrator's OAuth2 access token, and is open without one only in local development and tests ([ADR-008 amendment](blueprint/04-target-architecture/adr/ADR-008-framework-hardening.md#amendment-2026-12-09-mcp-on-platform-admin-tokens)); its write tools (create, create-many, update, delete; deletes go to Trash first) cover generated services only, and MCP never exposes the request logs or Trash ([ADR-008 amendment](blueprint/04-target-architecture/adr/ADR-008-framework-hardening.md#amendment-2026-12-09-mcp-write-tools-for-generated-services)). Sections below that describe SQL generation, bulk PUT/DELETE endpoints, search tags, MCP tools over every model or the x-tag payload scheme describe the upstream framework and do not apply to Fineract-Mod. Banking data lives only in PostgreSQL; see [db/migrations](../db/migrations/README.md).

## Prerequisites

- Node.js 22.x or higher
- MongoDB (for Mongoose models)
- Redis (for caching and queue)
- SQL database (optional, for Sequelize models)

## Installation

```bash
npm install
```

## Configuration

Copy `.env.example` to `.env` and configure:
- Database connections (MongoDB, Redis, SQL)
- API keys and secrets
- Environment settings

## Development

Fineract-Mod keeps banking data in PostgreSQL. It uses `DATABASE_URL`, which defaults to `postgres://localhost:5432/fineract_mod`. The connecting role needs `CREATEROLE`, because each tenant gets its own DB role (ADR-003). Before the first run:

```bash
createdb fineract_mod
npm run migrate                                           # platform schema
npm run tenant -- provision --key demo --name "Demo"      # a tenant: schema t_demo, role fm_t_demo, ACTIVE
```

API callers are service clients. Create them with `npm run client`, which prints the secret once:

```bash
npm run client -- create --id ops-admin --name "Platform operations" --scopes PLATFORM_ADMIN
npm run client -- create --id demo-lending --name "Lending service" --tenant demo --roles SERVICE_LENDING
# Fineract-style Basic auth as well (needs an IP allow-list):
npm run client -- create --id demo-basic --name "Legacy caller" --tenant demo --roles SERVICE_LENDING \
  --basic-username demolender --ip 127.0.0.1/32,::1/128
```

To get a 10-minute token, run `curl -u <client_id>:<secret> -d grant_type=client_credentials http://localhost:8080/fineract-provider/oauth2/token`. Then send `Authorization: Bearer <access_token>`. Platform clients can use `/tenants`; tenant clients can use the Fineract resources their roles allow. In production the server refuses to start without `AUTH_TOKEN_SIGNING_KEY` (at least 32 characters). Elsewhere it makes a throwaway key at start-up, so tokens stop working when it restarts.

Commands write their events to each tenant's `outbox_event` table. The workers process (`npm run workers`) hands them to the `outboxEvent` queue when `OUTBOX_DISPATCH_ENABLED=true`. That is off by default until webhook delivery exists (ADR-006), and until then events simply wait in the table.

Each tenant has a business date (`GET /fineract-provider/api/v1/businessdate`). It starts as today in the tenant's timezone, and the clock process (`npm run clock`) rolls it at local midnight. Operations can move it forward with `POST /businessdate`, never back, and at most to tomorrow. A platform administrator can go further with `POST /tenants/{key}/businessdate`.

Maker-checker (four-eyes) is off until a tenant admin turns it on per permission with `PUT /fineract-provider/api/v1/permissions` (`{"permissions": {"REPAYMENT_LOAN": true}}`, optionally `"makerCheckerThresholds"`). A held command answers 200 with `commandId`; a checker holding `<PERMISSION>_CHECKER` finds it in `GET /makercheckers` and approves it with `POST /makercheckers/{commandId}?command=approve`. Held commands expire after 72 hours (tenant config `makerCheckerTtlHours`), swept by the clock process.

Every tenant starts with its organisation reference data, in the kernel schema: a head office (id 1), NGN and the tenant's base currency enabled, the twelve payment-type rails (`MANUAL` is id 1) and working days set to every day. Tenant admins manage it through Fineract's `/offices`, `/staff`, `/currencies`, `/paymenttypes`, `/holidays` and `/workingdays` (`src/api/fineract/organisation.ts`). Holidays apply once activated (`POST /holidays/{id}?command=activate`). The schedule engine moves due dates with `adjustDueDate` from `src/kernel/organisation/contract.ts`.

Clients are served at Fineract's `/clients` and `/search` (`src/api/fineract/clients.ts`), including veend-tenant's calls C1–C4. Creating a client with the mobile number or BVN of an active client returns that client with `"deduplicated": true` instead of making another; OAuth2 callers can send `?strictCreate=true` to get 409 instead. Mobile numbers are stored in E.164 (`+234…`). BVN and NIN are stored encrypted. Only callers with `READ_CLIENT_PII` (or `ALL_FUNCTIONS`) see them, and a change to them waits for a checker by default (`/makercheckers`).

Custom fields use Fineract's `/datatables`, but no table is ever created: a datatable is a definition with typed columns, and its values live in the client's `attributes` (`src/api/fineract/datatables.ts`). `userdata` (whose `email` is the client's email) and `loandata` are seeded. Tenant admins add their own with `POST /datatables`; each change publishes a new JSON Schema version that every write is checked against. Columns that already hold values cannot be dropped or renamed.

Users and roles follow Fineract's `/users` and `/roles` (`src/api/fineract/users.ts`, `roles.ts`). A user belongs to an office, may be linked to a staff member of that office, and holds roles. Passwords must be 12 to 100 characters with upper- and lower-case letters, a digit and a symbol. They are hashed before the command runs, so the plaintext never reaches the command log. Users cannot sign in yet: sign-in waits for the identity-provider decision, so callers are still service clients. A role somebody holds cannot be disabled or deleted. Only a caller holding `ALL_FUNCTIONS` (or `CHECKER_SUPER_USER`) can hand those out, and nobody can change the permissions of a role they hold. `GET /audits` reads the command log, with each command's before/after changes on `GET /audits/{id}`; password hashes are redacted.

Lending starts with charges and loan products (`src/api/fineract/charges.ts`, `loanproducts.ts`), served by the `lender` and `bank` profiles. Their tables live in the tenant's lending schema, written only under the lending role (`db/migrations/capability/lending/`). A product keeps a version of its terms for each change: loans approved later use the new version, and `GET /loanproducts/{id}/versions` lists them. `PUT /loanproducts/{id}` takes back the whole `GET ?template=true` response, as veend-tenant sends it. GL account ids are stored as given until the chart of accounts lands in P3. `GET /loans/template` resolves a product's defaults and charges for a client. `POST /loans?command=calculateLoanSchedule` returns the repayment schedule for a proposed loan without saving anything (permission `CALCULATE_LOANSCHEDULE`); the engine behind it is `src/kernel/schedule/`, a port of Fineract 1.9's schedule generators. `POST /loans` without a command submits the loan, and `POST /loans/{id}?command=approve|undoapproval|reject|withdrawnByApplicant|disburse|undodisbursal` moves it through its life; `GET /loans/{id}?associations=all` reads it back in Fineract's shape (`src/capabilities/lending/loans/`). `POST /batches?enclosingTransaction=true` books a loan in one call (create, then approve and disburse with `relativeUrl: "loans/$.loanId?command=approve"`), all or nothing. A disbursement dated more than 3 days back waits for a checker (`DISBURSE_LOAN_CHECKER`); a tenant admin changes that limit with `PUT /configurations/1` (`{"value": 5}`, or `{"enabled": false}` for none). Repayments are `POST /loans/{id}/transactions?command=repayment` and are undone with `POST /loans/{id}/transactions/{txId}?command=undo` and `transactionAmount: 0`. A repayment dated before others re-allocates them as if it had come first, and posts only the difference. The same 3-day limit holds repayments for `REPAYMENT_LOAN_CHECKER`; undoing one older than 30 days (`PUT /configurations/2`), or any Remita or IPPIS payment, waits for `ADJUST_LOAN_CHECKER`. Operations staff waive interest with `?command=waiveinterest` and refund an overpaid loan with `?command=creditBalanceRefund` on the same path; both are undone like a repayment, and neither can be left out of step by a later backdated payment (the payment is refused until the waiver or refund is undone). `?command=writeoff` writes a loan off: the loss posted is only what was booked as income and is unpaid, so interest a periodic-accrual product never accrued is dropped rather than written off; `?command=undowriteoff` undoes it (always through a checker). Money collected afterwards is a recovery (`?command=recoverypayment`, income from recovery); with the `route-repayments-to-recovery` setting on (the default), an ordinary repayment on a written-off loan is booked as one, so veend-tenant's collections keep landing. The G3 scenario suite (`test/platform/e2e/g3-scenarios.test.ts`) drives whole loan lives through the API and checks the books after every step; run it with `G3_EVIDENCE_DIR=<folder>` to write each step's journal entries as JSON for finance. The chart of accounts is `/glaccounts` (`src/kernel/accounting/`): each new tenant gets the `veend-lending` template (or an empty chart when provisioned with `coaTemplate: none`), and a loan product may map only enabled detail accounts of the type each role needs. The ledger is written only by the posting engine (`post` in the accounting contract): code describes what happened by role and amount, never by GL account, and the database refuses unbalanced, edited or backdated-into-a-closed-period entries. `/glclosures` closes an office's books up to a date; `GET /journalentries` lists the lines. Finance posts manual entries with `POST /journalentries`: each waits for a checker with CREATE_JOURNALENTRY_CHECKER to approve it in `/makercheckers` (only CHECKER_SUPER_USER posts at once), and `POST /journalentries/{transactionId}?command=reverse` reverses one. `GET /runreports/TrialBalance` gives the trial balance as of `R_endDate` (READ_TRIALBALANCE). The kernel's interface (every `src/kernel/<area>/contract.ts`) is frozen: `docs/api/kernel-api.md` records it, and `npm run kernel-api:check` (run in CI) fails when the code differs; after an approved change, `npm run kernel-api` regenerates the report. A new product engine must pass the conformance suite in `test/platform/kernel/account/conformance.ts`. Loans and deposits are accounts of the account kernel (`src/kernel/account`): a product engine supplies the rules, and the kernel keeps the account's balances, status history, holds and ledger postings together, and reads its statement from the ledger. Interest arithmetic lives in one place, `src/kernel/interest` (InterestMath): day-count bases, rate conversion, Fineract's savings interest on balances, and the rounding-remainder carry that keeps rounded accrual postings adding up to their total; the schedule engine takes its rates from it. Loans are the first engine (`src/capabilities/lending/engine/`): pure event builders for disbursement, repayment, accrual, waiver, write-off and refund, which the kernel applies and posts. Close of business runs in the clock process (`npm run clock`): after each business-date roll it closes every tenant's COB date, one date at a time, each loan in its own transaction (`src/platform/cob/`, steps registered by lending and the kernel; today the due-date events, arrears classification, overdue penalties, periodic accrual, the NPA flag with interest in suspense, the per-loan integrity check, and the trial-balance check). `GET /cobruns` shows the runs (READ_COB); a failed run stops the tenant's COB until `POST /cobruns/{date}?command=retry`, and `POST /cobruns?command=pause|resume` stops and restarts it (PAUSE_COB). A command on a loan that COB has not reached yet closes that loan first; while COB holds a loan, commands on it get 409 `error.msg.loan.locked` and should retry. Arrears follow Fineract's delinquency model: each run classifies every active loan as of the next day by days past due less the product's `graceOnArrearsAgeing`, and every loan command reclassifies its loan at once, so a repayment moves it back the same day. `GET /loans/{id}` shows `delinquent` (days past due, amount overdue, last repayment) and `delinquencyRange`; `GET /loans/{id}/delinquencytags` lists the ranges it has been in (READ_DELINQUENCY_TAGS). New tenants get the CBN prudential ranges (Pass & Watch 1–30, Substandard 31–60, Doubtful 61–90, Lost 91+) in a default bucket that every new product uses unless it names another; tenant admins change them through `/delinquency/ranges` and `/delinquency/buckets`. A product that lists an overdue-instalment charge (`chargeTimeType` 9, a penalty) has it applied by COB once an instalment is `penalty-wait-period` days past due (default 2), dated the due date, and again every `feeInterval` if the charge recurs; `grace-on-penalty-posting` (default 0) moves the date later and `backdate-penalties-enabled` (default on) catches up instalments a run missed. Change them with `PUT /configurations/4`, `/5` and `/6`. A product with `overdueDaysForNPA` makes its loans non-performing (`isNPA`) once they are more than that many days past due; on accrual products their booked, unpaid interest then sits in the interest-in-suspense liability named by `interestInSuspenseAccountId` (account 36 in the default chart) until it is collected or the loan performs again. Close of business also checks each loan's balances against its instalments and its journal lines; a loan that disagrees is put on integrity hold (`integrityHold` on `GET /loans/{id}`, event `loan.integrity_hold_placed`), takes no commands and is skipped by COB until the records are repaired and a checker releases it with `POST /loans/{id}?command=releaseintegrityhold`. After each successful run COB also snapshots every active loan (`rpt_loan_snapshot`, kept 31 days plus month-ends); veend-tenant's reports `GET /runreports/Aging%20Detail?R_officeId=1` and `GET /runreports/ActiveLoansSummary?R_officeId=1&R_parType=3` read the latest snapshot, so a repayment shows the morning after (before the first run they compute live; the `x-report-metadata` header says which). Loan-loss provisioning follows Fineract's `/provisioningcriteria` and `/provisioningentries`: the default chart comes with criteria 1, "CBN MFB prudential" (1% performing, then 5%, 20%, 50% and 100% by days past due, on 12900 "Allowance for loan losses" and 52000), which maps no product until a tenant adds its products with `PUT /provisioningcriteria/1` (`{"loanProducts": [{"id": 1}]}`). Close of business classes every active loan into its CBN class (Credit risk's classification engine, `src/capabilities/risk/`) and keeps the result per COB date; `GET /runreports/LoanClassification?R_asOf=&R_exposureBasis=` totals it per class (READ_LOANCLASSIFICATION). `POST /provisioningentries` (`date`, with `dateFormat` and `locale`) drafts a run from that classification for a date whose close of business has run (not the business date itself); `?command=recreateprovisioningentry` rebuilds a draft, and `?command=createjournalentry` posts it once a checker with CREATE_PROVISIONJOURNALENTRIES_CHECKER approves it in `/makercheckers`. Posting books only the change since the last posted run (`GET /provisioningentries/entries?entryId=` shows each line's allowance, previous amount and delta). A bulk write-off is a `/batches` call with up to 500 `loans/{id}/transactions?command=writeoff` requests, each with its own result; give each an `externalId` (or an `Idempotency-Key` item header) and the batch can be resent safely: loans already written off answer as before and nothing posts twice. `GET /jobs` lists Loan COB (job 1) with its run history, and `POST /jobs/1?command=executeJob` (EXECUTEJOB_SCHEDULER) starts the next due COB date at once, for the clock to finish.

Each tenant also has one schema and DB role per capability (`t_<key>__lending`, `t_<key>__kernel`, ...), created by `npm run migrate`. A command declared with `capability: 'lending'` runs its handler under the lending role, so it can only use lending and kernel tables. Code under `src/capabilities/` and `src/kernel/` imports other capabilities and kernel areas only through their `contract.ts`; `npm run lint` enforces it (db/migrations/README.md, ADR-011).

A deployment runs one profile, set with `DEPLOYMENT_PROFILE`: `lender` (the default), `treasury` or `bank`. The profile decides which capabilities' API resources are served and which processes may start (`src/config/profiles.ts`). Every process starts through `node dist/main.js <process>`: `api`, `worker`, `clock`, and, under `bank` only, `channel-api` (port `CHANNEL_API_PORT`, 8081) and `report-worker` (reads `DATABASE_REPLICA_URL`). Logs are one JSON object per line on stdout (`LOG_FORMAT=json`, the default outside development and test), with secrets and personal data redacted.

Deployment settings that protect sign-in (G0 security review, `security-tenancy.md` §6):

- `PII_MASTER_KEY` (at least 32 characters) encrypts BVN and NIN. Production refuses to start without it; elsewhere a fixed development key is used. To rotate, move the old key to `PII_PREVIOUS_MASTER_KEY` and set a new one. Keep it as safe as a database backup: without it the stored BVNs cannot be read.
- `NODE_ENV` must be set for compiled code (`node dist/...`); the process refuses to start without it. The image and compose set `production`.
- `TRUST_PROXY`: `no` (default), `yes` (one proxy hop), a hop count, or a comma-separated list of proxy CIDRs. It never trusts every hop, so callers cannot choose their own IP address.
- `AUTH_FAILURE_LIMIT` and `AUTH_FAILURE_WINDOW_MS` (default 20 failed sign-ins per address per 5 minutes) and `AUTH_MAX_CONCURRENT_VERIFICATIONS` (default 16 per process). Over either limit, or when Redis is unavailable, sign-in answers 429 with `Retry-After`.

Close of business performance (`scripts/perf/cob-perf.ts`, cob-jobs §14): the script builds a throwaway database (`fineract_mod_perf`, or `PERF_DATABASE_URL`), books five template loans through the API, clones them up to the number asked for, and runs close of business day by day with worker processes, printing one JSON line per day (time, loans per second, failures, integrity holds, trial balance, GL balances against journal lines):

```bash
npx tsx scripts/perf/cob-perf.ts --loans 100000 --workers 6 --concurrency 4 --days 3   # --keep leaves the data
PERF_PROFILE=1 npx tsx scripts/perf/cob-perf.ts --loans 2000 --workers 1              # time per step, statements per loan
```

`DB_PREPARED_STATEMENTS=true` makes transactions reuse prepared statements per connection (about 25% more close-of-business throughput in that run). It is off by default because PgBouncer in transaction mode supports prepared statements only from 1.21 with `max_prepared_statements` set.

To run the whole stack in Docker on PostgreSQL 16 and Redis:

```bash
export AUTH_TOKEN_SIGNING_KEY=$(openssl rand -hex 32)
export PII_MASTER_KEY=$(openssl rand -hex 32)
docker compose up --build                                  # lender: migrate, then api, worker, clock
DEPLOYMENT_PROFILE=bank docker compose --profile bank up   # adds channel-api and report-worker
```

```bash
# Start development server with hot reload
npm run dev

# Start queue workers
npm run workers

# Start queue clock (scheduled jobs)
npm run clock
```

## Building

```bash
# Build TypeScript to JavaScript
npm run build

# Start production server
npm start
```

## Generating Services

Use the **`generate`** script to create a new service (model, controller, routes, and MCP integration). It runs the gulp service task with the correct gulpfile via `npx`, so you don't need to install gulp globally or pass `--gulpfile gulpfile.cjs` manually.

```bash
# Generate a new service (MongoDB/Mongoose by default)
npm run generate -- --name Users

# Short form: -n instead of --name
npm run generate -- -n Product

# For SQL-based models
npm run generate -- --name Products --sql
# See docs/SQL_POPULATE.md to add reference fields and use ?populate= on GET requests.

# For API-based models (external API as data source)
npm run generate -- --name ExternalData --baseurl https://api.example.com --endpoint data
```

Optional flags: `-n` / `--name` (required), `-b` / `--baseurl`, `-e` / `--endpoint`, `--sql`.

This generates TypeScript files in `src/`:
- `src/models/Users.ts` - Model with schema descriptions
- `src/controllers/Users.ts` - Controller with MCP annotations
- `src/routes/users.ts` - Routes with versioning
- `src/mcp/services/users.registration.ts` - MCP integration file
- Test files in `test/` directory

## Testing

### Prerequisites for tests

- **Node.js** 22.x or higher
- **MongoDB** — required for Mongoose models and for any generated Mongo-based endpoints
- **Redis** — used by the test setup (cache/queue); tests clear Redis DBs before running
- **SQL database** — required only if you have (or generate) SQL-based endpoints

Ensure `.env` and optionally `.env.test` are configured (e.g. `LOG_MONGOLAB_URL`, `REDIS_URL`, `REDIS_QUEUE_URL`, and SQL vars if you use SQL). The test runner loads `.env` then `.env.test` (test overrides).

### Running the full unit tests

**1. Install and configure**

```bash
npm install
# Copy .env.example to .env (and .env.test if needed) and set MongoDB, Redis, and optional SQL URLs.
```

**2. (Optional) Generate endpoints so the full suite runs**

If you want the same test coverage as the template (Mongo, SQL, and API-based endpoints that call them), generate:

- A **SQL-based** endpoint, then an **API-based** endpoint that uses it as the backend:
  ```bash
  npm run generate -- --name order --sql
  npm run generate -- --name externalorder --baseurl http://localhost:8080 --endpoint orders
  ```
- A **Mongo-based** endpoint, then an **API-based** endpoint that uses it as the backend:
  ```bash
  npm run generate -- --name item
  npm run generate -- --name externalitem --baseurl http://localhost:8080 --endpoint items
  ```

**3. Start the server for API route tests (optional but recommended)**

Tests for **API-based** routes (e.g. `/externalorders`, `/externalitems`) call the real HTTP server so that the “external” API is available. Start the app on the default port (8080) in a separate terminal:

```bash
npm run build
npm start
```

Leave it running, then in another terminal run the tests. If your server uses a different URL, set `TEST_API_BASEURL` (e.g. `TEST_API_BASEURL=http://localhost:3000 npm test`).

**4. Run the tests**

```bash
# Run all tests (Mocha; uses test/run.mjs, which loads .env and .env.test)
npm test

# Run with coverage
npm run test:coverage

# Watch mode (re-run on file changes)
npm run test:watch
```

Controller and model tests do not require the server. Route tests for **API-based** endpoints do: they use `TEST_API_BASEURL` (default `http://localhost:8080`) to send requests to the running app.

## POST requests and x-tag

All **POST** requests must include an **`x-tag`** header (or query param `x-tag`). Otherwise the API returns **400** with a clear error message.

1. Get a tag: `GET /initialize` → response includes `data['x-tag']`.
2. Send it on every POST: `x-tag: <value>` in the request header.

See the main [docs index](./index.md#x-tag-requirement-for-post-requests) for the exact error response and details.

## MCP Integration

MCP is enabled when **`ENABLE_MCP=true`** or when **`NODE_ENV=development`** (see `config.enableMcp`). No separate "start MCP server" step is needed: the API server exposes the MCP HTTP transport at **`/mcp/http`** when MCP is enabled.

1. Start the API server with MCP enabled (`npm run dev` or `ENABLE_MCP=true npm start`).
2. Generate client configuration: `GET /mcp/config?format=claude&transport=http`
3. In Cursor (or another MCP client), add an HTTP server with `url: http://localhost:8080/mcp/http`.
4. See [MCP Guide](./MCP_GUIDE.md) and [docs index](./index.md#model-context-protocol-mcp-integration) for tools and resources.

The framework automatically exposes:
- **MCP tools** (per model): `create_<model>`, `create_many_<model>`, `update_<model>`, `delete_<model>` (model name lowercased, e.g. `create_items`).
- **MCP resources**: `<model>://list`, `<model>://{id}`, `<model>://search` (with optional `?limit=&skip=` on list; response includes `pagination.nextPageUri`).
- Schema field descriptions for LLM context and **`GET /{service}/schema`** for metadata.

### MCP Configuration Endpoints

**Generate Client Configuration:**
```bash
# Get configuration for Claude Desktop
curl http://localhost:8080/mcp/config?format=claude&transport=http > mcp-config.json

# Get configuration for ChatGPT
curl http://localhost:8080/mcp/config?format=chatgpt&transport=http > mcp-config.json

# Get server information
curl http://localhost:8080/mcp/info
```

See [MCP Guide](./MCP_GUIDE.md) for complete documentation.
