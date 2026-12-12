# Module: Accounting (chart of accounts, journal entries, product mapping, closures)

> Phase: P3 · Priority: P0 · Status: Spec draft
> Capability: **Financial kernel (L2): `PostingService`, chart of accounts, closures. Manual journals are served through the Finance ops posting desk** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Fineract reference: `fineract-accounting` (`JournalEntry`, `ProductToGLAccountMapping`, `GLClosure`, `AccountingProcessorHelper`), `GLAccount` / `GLAccountType` ([V] `:25-29`), `AccountingRuleType` ([V] `:30-33`), `AccrualBasedAccountingProcessorForLoan`, `CashBasedAccountingProcessorForLoan`, `AccountingConstants` (roles, [V] `:37-166`)
> veend-tenant touchpoints: indirect. Hard-coded GL ids in `createLoanProduct` ([V] `lendlot/index.js:870-881`). No GL reads today.

## 1. Overview & business purpose

This module is the tenant's general ledger: the chart of accounts, immutable balanced journal entries (automatic from lending events, plus manual), role-based mapping from product events to accounts, period closures, running balances and the trial balance. It is the authoritative financial record for the lender's books.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-ACC-01 | CoA: CRUD for GL accounts with `glCode` (unique), name, type (ASSET/LIABILITY/EQUITY/INCOME/EXPENSE), usage (HEADER/DETAIL), parent, `manualEntriesAllowed`, `disabled`, and a tag (classification) |
| FR-ACC-02 | Seed the CoA from a **template** at tenant provisioning (default Veend lending template = the LendLot CoA structure, ids remapped) |
| FR-ACC-03 | `PostingService.post(PostingRequest[])`: resolve roles to accounts (product mapping, optional payment-type or charge override), validate balance and closures, persist the entry and lines, update `gl_balance` |
| FR-ACC-04 | Manual journal entries with ≥ 2 lines, balanced, DETAIL accounts with `manualEntriesAllowed`, an optional reference and attachments. Maker-checker mandatory |
| FR-ACC-05 | Reversal of a journal entry (manual entries only; system entries are reversed through their source transaction) |
| FR-ACC-06 | GL closures per office: `closingDate`. Posting at or before it is rejected. Delete the latest closure (reopen) with maker-checker |
| FR-ACC-07 | Queries: journal entries by account, office, date range, source, loan or transaction; account ledger with running balance; trial balance as of a date; balance sheet and income statement (by account type and tag) |
| FR-ACC-08 | Financial-activity mappings (Fineract `acc_gl_financial_activity_account`): e.g. ASSET_TRANSFER, LIABILITY_TRANSFER, OPENING_BALANCES_CONTRA |
| FR-ACC-09 | **Opening balances** posting for migration (source type `MIGRATION`) |
| FR-ACC-10 | **Account categories** (recovery-team F-04): a configurable category tree on GL accounts (e.g. Cash Balances, Due From, Loans and Advances, Fixed Assets, Other Assets, Deposit Accounts, Other Liabilities, Capital & Reserves, Interest Income, Staff Costs, Overheads, as seen in the BankOne TB/BS [V]). It drives financial-statement and regulatory groupings, separately from GL type |
| FR-ACC-11 | **Cash-flow statement** (indirect method) from GL movements by category mapping (recovery-team F-42) |

## 3. Features

| Feature | MVP? |
|---|---|
| CoA + template seeding | Yes |
| Automatic postings: loan events (disburse, accrual, repayment, waiver, write-off, recovery, refund, reversal) | Yes |
| Accounting rules NONE / CASH / ACCRUAL_UPFRONT / ACCRUAL_PERIODIC | Yes |
| Payment-type clearing accounts | Yes |
| Manual JEs + maker-checker | Yes |
| Closures | Yes |
| Provisioning postings | Yes (see [writeoff-provisioning](writeoff-provisioning.md)) |
| Accounting rules as JE templates (Fineract `acc_accounting_rule`) | No |
| Multi-currency revaluation | No |
| Accruals for non-loan items | No |

## 4. Business rules

| ID | Rule |
|---|---|
| BR-ACC-01 | Every entry is balanced: Σ debit = Σ credit, per currency (deferred constraint) |
| BR-ACC-02 | Lines only on DETAIL, non-disabled accounts |
| BR-ACC-03 | Entries are immutable. Corrections happen by reversal (`reverses_entry_id`). A reversal is dated the original date if the period is open; otherwise the first open date with the original value date recorded |
| BR-ACC-04 | **Role resolution order:** (product, role, paymentType, charge) → (product, role, paymentType) → (product, role, charge) → (product, role). A missing mapping is a configuration error that fails the command (422 `GL_MAPPING_MISSING`), so it is never posted to suspense silently |
| BR-ACC-05 | Account type sign conventions: ASSET and EXPENSE are debit-normal; LIABILITY, EQUITY and INCOME are credit-normal. `gl_balance.balance` is stored debit-positive |
| BR-ACC-06 | A GL account with a non-zero balance, or used in mappings, cannot be disabled or deleted |
| BR-ACC-07 | Closures are monotonic per office. Only the latest can be deleted |
| BR-ACC-08 | Trial balance invariant: Σ all `gl_balance` = 0 per tenant and currency. Checked after COB and alarmed (operations §1) |

## 5. Data model

```sql
CREATE TABLE gl_account (id BIGSERIAL PRIMARY KEY, gl_code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  type SMALLINT NOT NULL CHECK (type BETWEEN 1 AND 5), usage SMALLINT NOT NULL CHECK (usage IN (1,2)), -- 1 DETAIL, 2 HEADER (Fineract)
  parent_id BIGINT REFERENCES gl_account(id), hierarchy TEXT NOT NULL, manual_entries_allowed BOOLEAN DEFAULT true,
  disabled BOOLEAN DEFAULT false, tag TEXT, description TEXT, legacy_fineract_id BIGINT UNIQUE);
CREATE TABLE gl_balance (gl_account_id BIGINT REFERENCES gl_account(id), office_id BIGINT, currency_code CHAR(3), stripe SMALLINT DEFAULT 0,
  balance NUMERIC(19,6) NOT NULL DEFAULT 0, PRIMARY KEY (gl_account_id, office_id, currency_code, stripe));
CREATE TABLE gl_closure (id BIGSERIAL PRIMARY KEY, office_id BIGINT NOT NULL, closing_date DATE NOT NULL, comments TEXT,
  command_id BIGINT NOT NULL, deleted BOOLEAN DEFAULT false, UNIQUE (office_id, closing_date));
CREATE TABLE financial_activity_mapping (activity SMALLINT PRIMARY KEY, gl_account_id BIGINT NOT NULL REFERENCES gl_account(id));
CREATE TABLE posting_rule (accounting_rule TEXT, event TEXT, part TEXT, debit_role TEXT, credit_role TEXT, version INT,
  PRIMARY KEY (accounting_rule, event, part, version));   -- seeded from the table in processing.md §3
-- journal_entry / journal_line: see data-architecture.md §3
CREATE INDEX ix_jl_account ON journal_line (gl_account_id, entry_id);
CREATE INDEX ix_je_date ON journal_entry (entry_date, office_id);
CREATE INDEX ix_je_source ON journal_entry (source_type, source_id);
```

`PostingRequest` (TypeScript):

```ts
interface PostingRequest {
  event: 'DISBURSEMENT'|'FEE_AT_DISBURSEMENT'|'ACCRUAL'|'ACCRUAL_ADJUSTMENT'|'REPAYMENT'|'WAIVE_INTEREST'|'WAIVE_CHARGE'
       |'WRITEOFF'|'RECOVERY'|'REFUND'|'PROVISION'|'MIGRATION_OPENING';
  accountingRule: 'CASH'|'ACCRUAL_UPFRONT'|'ACCRUAL_PERIODIC';
  productId: number; officeId: number; currency: string; valueDate: LocalDate;
  paymentTypeId?: number; loanId?: number; clientId?: number;
  parts: { part: 'PRINCIPAL'|'INTEREST'|'FEE'|'PENALTY'|'OVERPAYMENT'|'TOTAL'; amount: Decimal; chargeId?: number }[];
  source: { type: string; id: number }; commandId: number;
}
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET /glaccounts?type=&usage=&manualEntriesAllowed=&disabled=`, `GET /glaccounts/{id}`, `GET /glaccounts/template`, `POST /glaccounts`, `PUT /glaccounts/{id}`, `DELETE /glaccounts/{id}` | Fineract [V] | Chart of accounts; `type`, `usage` enums as Fineract |
| `GET /journalentries?glAccountId=&officeId=&fromDate=&toDate=&loanId=&savingsId=&transactionId=&entityType=&manualEntriesOnly=&offset=&limit=`, `GET /journalentries/{entryId}?transactionDetails=true` | Fineract [V] | Lines grouped by `transactionId` |
| `POST /journalentries` (manual: `officeId`, `transactionDate`, `credits[]`, `debits[]`, `paymentTypeId`, `referenceNumber`, `comments`) | Fineract [V] | Maker-checker; served by the Finance ops posting desk |
| `POST /journalentries/{transactionId}?command=reverse` | Fineract [V] | Contra entries, never deletes |
| `GET/POST/DELETE /glclosures`, `/glclosures/{id}` | Fineract [V] | Posting into a closed period fails |
| `GET/POST/PUT/DELETE /accountingrules` | Fineract [V] | Templates for manual entries (entry codes) |
| `GET/POST/PUT/DELETE /financialactivityaccounts` | Fineract [V] | Financial-activity mappings |
| `POST /runaccruals` | Fineract [V] | Periodic accrual up to a date |
| `GET /runreports/TrialBalance`, `GET /runreports/GeneralLedgerReport` [A stock report names] | Fineract [V] mechanism | Trial balance and GL detail via `/runreports` |
| `GET /glaccounts/{id}/balance?asOf=` | [Extension] | Striped balance read |
| `GET /postingrules` | [Extension] (read-only) | Role-based posting matrix catalogue |

## 7. Service-layer responsibilities

`PostingService` (the only writer of ledger tables), `GlMappingResolver`, `ClosureGuard`, `BalanceUpdater` (with striping), `TrialBalanceQuery`, `LedgerQuery`, `ManualJournalCommand`, `CoaTemplateSeeder`.

## 8. Dependencies

platform-core, organisation (office, payment types). Consumed by all financial modules. Has no dependency on lending (ADR-004).

## 9. Integration

- Event `journal.posted` (finance subscribers).
- Export to the ERP: CSV/JSON daily GL extract (P5) [A: target ERP?].

## 10. Authorization

`CREATE/UPDATE/READ_GLACCOUNT`, `CREATE_JOURNALENTRY` (+ `_CHECKER`), `REVERSE_JOURNALENTRY` (+ `_CHECKER`), `CREATE/DELETE_GLCLOSURE` (+ `_CHECKER`), `READ_JOURNALENTRY`, `READ_TRIALBALANCE`.

## 11. Transactional & accounting implications

This module *is* the accounting implication. The posting matrix is in [processing §3](../04-target-architecture/processing.md#3-accounting-engine).

## 12. Edge cases

| Case | Behaviour |
|---|---|
| Hot account contention (FUND_SOURCE) | Striped `gl_balance` rows (stripe = the posting transaction's id mod 64, so one transaction's postings share a stripe; until the P4 performance run it was entry id mod 8, which queued and deadlocked close of business), summed on read |
| Posting into a closed period from a backdated repayment | 403 (closed-period code), unless the tenant has `post_to_first_open_date=true` |
| Migrated unbalanced Fineract groups | Quarantined to `migration_exception` and reported. They are posted against a `MIGRATION_SUSPENSE` account only with finance approval |
| A product mapping changed mid-life | Applies to new entries only. The reversal of an old transaction uses the **original entry's accounts** (mirror), not the current mapping |

## 13. Testing

- Unit: role resolution precedence; sign conventions.
- Property: random sequences of commands keep the trial balance at zero, and Σ portfolio lines per loan = loan principal outstanding.
- Golden: journal lines for each event match Fineract's `acc_gl_journal_entry` for the same scenario (accounts mapped by role).
- Migration: opening trial balance equals the LendLot trial balance on the cut-over date, to the kobo.

## 14. Status & gaps

- **Built (P3, 2026-12-11): the chart of accounts (FR-ACC-01, FR-ACC-02, BR-ACC-02 for mappings, BR-ACC-06 for mappings).**
  - Table `gl_account` in the kernel schema ([`db/migrations/capability/kernel/0005_chart_of_accounts.sql`](../../../db/migrations/capability/kernel/0005_chart_of_accounts.sql)), Fineract's columns and enums. A trigger computes the hierarchy path (Fineract's form: '.' for a top account, then parent path, id, dot) and recomputes it down the tree when an account moves.
  - Commands `src/kernel/accounting/` (CREATE/UPDATE/DELETE_GLACCOUNT, kernel role). Routes `src/api/fineract/glaccounts.ts`: `GET /glaccounts` with Fineract's filters, `GET /glaccounts/template`, `GET /glaccounts/{id}?template=true`, `POST`, `PUT`, `DELETE`. Tests: `test/platform/kernel/accounting/api.test.ts`, and the mapping checks in `test/platform/capabilities/lending/api.test.ts`.
- How the built version reads the spec:
  - FR-ACC-02: templates are `veend-lending` (the default) and `none` (an empty chart, for a tenant migrated from Fineract, which loads its own accounts and ids); `POST /tenants` refuses other names. The kernel migration seeds the template, so every tenant has it before any capability migrates. Its 35 accounts put a detail account of the right type at each GL id veend-tenant hard-codes for products (5, 6, 7, 8, 9, 10, 19, 24, 30, 31, 32, 33), so its `createLoanProduct` works unchanged. [A] The names and GL codes are placeholders until the production CoA export (D2).
  - The tree is stricter than Fineract: a parent must be a header **of the same type**, an account cannot move under its own sub-account, a header with sub-accounts stays a header and keeps its type (`error.msg.glaccount.parent.type.mismatch`, `.parent.is.descendant`, `.header.has.children`, `.type.cannot.change.has.children` [A codes, ours]). Fineract's own rules and codes are kept: parent must be a header (`error.msg.glaccount.parent.invalid`), not itself, GL code unique (`error.msg.glaccount.glcode.duplicate`), no delete with sub-accounts.
  - BR-ACC-06, for mappings: capabilities register what uses GL accounts (`registerGlAccountUser`; lending registers loan product mappings). A used account cannot be disabled (Fineract's `error.msg.glaccount.attached.to.product`), deleted, or change type or usage (the same code [A]). Payment types' clearing account column now references `gl_account`. The balance half of BR-ACC-06 arrives with the posting engine.
  - FR-ACC-01 tag: Fineract's `tagId` is a code value; codes are not built, so any tag id is 404 and reads show `tagId: { id: 0 }`, as Fineract 1.9 returns an untagged account. FR-ACC-10 account categories are separate and not built yet.
  - Divergence: Fineract's update requires one of name, glCode, parentId, type, description or disabled (so an update of only `manualEntriesAllowed` or `usage` is refused there); here any field will do.
- **Built (P3, 2026-12-11): the posting engine (FR-ACC-03, BR-ACC-01..05, BR-ACC-07/08), closures (FR-ACC-06) and the journal-entry read API (part of FR-ACC-07).**
  - Tables `posting_rule`, `journal_entry`, `journal_line`, `gl_balance` and `gl_closure` in the kernel schema ([`db/migrations/capability/kernel/0006_ledger.sql`](../../../db/migrations/capability/kernel/0006_ledger.sql)). The database enforces the ledger's rules whatever the caller does: a deferred constraint trigger refuses an unbalanced entry, or one without both sides, at commit (BR-ACC-01); lines only on enabled detail accounts (BR-ACC-02); journal tables are append-only for the kernel role and every capability (BR-ACC-03); `gl_balance` is kept by a trigger, debit-positive and striped by entry id mod 8, and the application cannot write it (BR-ACC-05); nothing is dated on or before the office's latest closure; closures stay monotonic, only the latest is deleted, and a deleted one stays deleted (BR-ACC-07).
  - `PostingService` is `post` / `reverseEntry` in `src/kernel/accounting/posting.ts`, published through the accounting contract. A command passes `PostingRequest`s (event, accounting rule, product, office, currency, value date, payment type, loan and client, amounts by part, source) and never a GL account. Lending registers loan products as the source of role mappings (`registerGlMappingSource`).
  - Closures: `src/kernel/accounting/closures.ts` (CREATE/UPDATE/DELETE_GLCLOSURE) and `src/api/fineract/glclosures.ts`. Journal entries: `GET /journalentries` and `GET /journalentries/{id}` (`src/api/fineract/journalentries.ts`, queries in `ledger.ts`). `GET /glaccounts?fetchRunningBalance=true` now returns real balances. Tests: `test/platform/kernel/accounting/posting.test.ts`, including a property test that random postings keep the trial balance at zero.
- How the built version reads the spec:
  - The posting matrix of processing §3 is seeded per accounting rule (`ACCRUAL_PERIODIC`, `ACCRUAL_UPFRONT`, `CASH`; NONE posts nothing). A part with no rule under the product's accounting rule is not booked: cash-based books have no accruals, post nothing for a waiver, and write off principal only. A fee paid at disbursement goes to income under accrual-upfront and cash, and settles the fee receivable under accrual-periodic. `PROVISION` and `MIGRATION_OPENING` rows arrive with provisioning (P5) and opening balances (FR-ACC-09). Interest in suspense (P4, 2026-12-11; `capability/kernel/0011_interest_in_suspense.sql`, accrual rules only) adds ACCRUAL_SUSPENDED (Dr interest receivable, Cr INTEREST_IN_SUSPENSE), INTEREST_SUSPENDED (Dr interest income, Cr suspense), INTEREST_SUSPENSE_RELEASED (Dr suspense, Cr interest income) and WRITEOFF_SUSPENDED (Dr suspense, Cr interest receivable); these rows need finance sign-off with the rest of the matrix.
  - BR-ACC-04 order, with the payment type's clearing account placed after the product's own payment-type mapping: (role, payment type, charge), (role, payment type), then for FUND_SOURCE the payment type's `clearing_gl_account_id`, then (role, charge), (role). A product's explicit per-rail mapping is the more specific choice, so it wins over the rail's tenant-wide clearing account.
  - A missing mapping fails the command with Fineract's 404 `error.msg.productToAccountMapping.not.found`, not the spec's 422 `GL_MAPPING_MISSING`: the API follows Fineract as-is (ADR-012), and Fineract has no 422. Other refusals use Fineract's journal-entry codes: `error.msg.glJournalEntry.invalid.future.date`, `.accounting.closed`, `.account.disabled`.
  - Lines on the same account, side and role are added together (a repayment debits FUND_SOURCE once, as Fineract does). The deferred balance check is forced at the end of each posting, so a broken entry fails its command rather than the commit.
  - Reversal mirrors the original's lines on the original's accounts, keeps its transactionId, and is dated the original date if open, otherwise the day after the latest closure (BR-ACC-03), keeping the original value date. An entry is reversed at most once, and a reversal is not reversed (`error.msg.glJournalEntry.already.reversed` [A]). There is no row lock, because the ledger grants no UPDATE; a unique constraint settles a race.
  - Closures follow Fineract: per office (a parent's closure does not close its branches), not in the future, not before the latest, comments only on update, only the latest deleted. Fineract also flags rather than deletes (`is_deleted`). A duplicate date answers `error.msg.glclosure.glcode.duplicate` [A].
  - BR-ACC-06, balance half: an account with journal lines cannot be deleted (Fineract's `error.msg.glaccount.glcode.invalid.delete.transactions.logged`) or change usage (`.invalid.update.transactions.logged`); here it cannot change type either (same code). An account with a non-zero balance cannot be disabled (`error.msg.glaccount.invalid.disable.balance.not.zero` [A, ours]: Fineract allows it).
  - `/journalentries` lists lines as Fineract does (one row per line, grouped by `transactionId`), ordered by date then id, with Fineract's filters. Running balances are computed on request in the account's natural sign, where Fineract fills them by a periodic job. `limit` is capped at 1000. `transactionDetails` waits for loan transactions. `createdByUserName` (journal) and `createdByUsername` (closures) name the user, or a service client as `SERVICE:<id>`; Fineract's user ids are not returned [A].
  - Every posting emits `journal.posted` (§9) with its lines.
  - Events are data (P3 account kernel, 2026-12-11): a product kind adds its events with `posting_rule` rows, and `PostingRequest.event` takes any upper-case name; one with no rule under any accounting rule fails as a programming error. Lines carry a `savings_id` dimension beside `loan_id`, and `/journalentries` filters by `savingsId` and `entityType=2`.
- **Built (P3, 2026-12-11): manual journal entries and their reversal (FR-ACC-04, FR-ACC-05) and the trial balance report (part of FR-ACC-07).**
  - Commands CREATE_JOURNALENTRY and REVERSE_JOURNALENTRY (`src/kernel/accounting/journal.ts`; `postManual` and `reverseManual` in `posting.ts`); routes `POST /journalentries` and `POST /journalentries/{transactionId}?command=reverse` (`src/api/fineract/journalentries.ts`); `GET /runreports/TrialBalance` (`src/api/fineract/runreports.ts`) with the new READ_TRIALBALANCE permission (migration `db/migrations/tenant/0018_trial_balance_permission.sql`). Line comments: `journal_line.comments` (`db/migrations/capability/kernel/0009_manual_journal.sql`). Tests: `test/platform/kernel/accounting/journal.test.ts`.
  - FR-ACC-04 maker-checker is mandatory: a manual entry always waits for CREATE_JOURNALENTRY_CHECKER, whatever the tenant's `/permissions` setting, and its rules are checked when the checker approves it. Only a maker with CHECKER_SUPER_USER posts at once (ALL_FUNCTIONS does not skip it). A reversal follows the tenant's maker-checker setting for REVERSE_JOURNALENTRY.
  - Refusals in Fineract 1.9's order and codes: future date, closed period, `error.msg.glJournalEntry.invalid.no.debits.or.credits`, `.empty.account.or.amount` (an amount not above zero), `.mismatch.debits.credits`, `.account.disabled`, `.account.manual.adjustments.not.permitted`. The currency must be one the tenant has enabled; the office and payment type must exist. A one-line entry is refused (each side needs a line), as FR-ACC-04's "≥ 2 lines" asks.
  - The transactionId is `M` + the id of the command that posts the entry (for a held entry, the approval's), where Fineract generates a random hex id when it posts. Each line may carry its own `comments` [Extension]; otherwise it shows the entry's.
  - Reversal finds the manual entries of that transactionId not yet reversed and mirrors them under a new `M` transactionId (with the given comments, else the original lines'). Nothing to reverse, a reversal, or a system posting's transactionId answers 404 `error.msg.journalEntries.transactionId.invalid` [A code]: system postings are reversed by undoing their loan transaction.
  - `GET /runreports/TrialBalance` [A report name and columns: Fineract's is a Pentaho report]: `R_endDate` (default the business date), `R_officeId` (with its sub-offices), `R_currencyCode`; one row per detail account with a balance, on its debit or credit side, as GenericResultsetData or plain rows (`genericResultSet=false`).
  - Placement: the posting desk is served by the kernel, so every profile has it, where ADR-011 places it in the Finance ops capability (bank profile only). See the decision raised 2026-12-11.
  - Not built: attachments (FR-ACC-04; documents arrive with the documents module), Fineract's accounting-rule templates (`accountingRule` in the body, 400) and the GL detail report.
- **Built (P4, 2026-12-12): system entries to explicit accounts** (kernel API 1.2.0): `postSystemEntry` in `posting.ts`, published through the accounting contract, posts a balanced entry to GL accounts a capability names from its own configuration, with a manual entry's checks (date, closures, enabled detail accounts) except "manual entries allowed", `manual = false` and its own event name. Provisioning runs use it (event `PROVISIONING`, transactionId `P<entryId>`; [writeoff-provisioning](writeoff-provisioning.md) §14). The default chart gained 37, 12900 "Allowance for loan losses", a contra-asset under 12000 (`capability/kernel/0013_loan_loss_allowance.sql`); provisioning criteria register as a user of the accounts they name (BR-ACC-06).
- Not built yet: the GL detail report over `/runreports`, `GET /glaccounts/{id}/balance` and `/postingrules` [Extension], financial-activity mappings, opening balances, provisioning entries, statements, account categories, cash-flow statement. The trial balance query exists (`readTrialBalance`) for COB checks and the reports.
- [A] Production CoA export; mapping of GL ids 5, 9, 30, 32, 31, 24, 6, 10, 7, 8, 19, 33 to names and codes (`acc_gl_account`).
- [A] Finance's ERP and reporting requirements (CBN returns).
