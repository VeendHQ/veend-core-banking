# Hand-off: Finance and Accounting

> **Audience:** the finance controller, accountants and the finance SME on the programme. **Your role:** you own accounting policy, you sign every posting rule, and you approve opening balances at each migration.

## 1. What Fineract-Mod gives you

- **One balanced, append-only ledger** per tenant. Every financial event posts in the same transaction as the business change, so the sub-ledger always equals the GL. Corrections are reversals, never edits.
- **Posting by role**: products map roles (loan portfolio, interest receivable, fund source, ...) to your GL accounts; each payment rail has its own clearing account, so settlement reconciliation is per rail.
- **Closures**: once you close a period, nothing posts into it. Back-dated items are rejected, or posted at the first open date if you choose that policy.
- **Reports from the ledger**: trial balance, GL detail, balance sheet, income statement, cash flow, statements, call-over, PAR, provisioning, and CBN returns that tie to the TB.
- **Maker-checker** on manual journals, closures, provisioning, write-offs and large reversals, with amount thresholds you set.

## 2. Decisions we need from you

| # | Decision | Default proposed | Due | Reference |
|---|---|---|---|---|
| F-1 | Accrual mode per product: upfront (as LendLot today, `accountingRule 4`) or periodic | Keep upfront for migrated products; periodic for new | G-D (D6) | [accounting](../05-modules/accounting.md), [processing §3](../04-target-architecture/processing.md#3-accounting-engine) |
| F-2 | Write-off treatment: against allowance or direct to loss; unearned interest under upfront accrual | Against allowance; reverse unearned interest | G-D (D6) | [writeoff-provisioning](../05-modules/writeoff-provisioning.md) |
| F-3 | Provisioning rates and basis (CBN prudential 1% / 5 / 20 / 50 / 100%; exposure basis) | CBN prudential on the outstanding-principal basis (BR-WO-04a default), printed on every run | Before G4, with compliance | RT-01, RT-02 |
| F-4 | Interest in suspense for Substandard and worse | On | Before G4 | RT-03 |
| F-5 | Reversal windows and maker-checker thresholds per command | Reversal > 1 day or > ₦500,000 needs a checker [A] | G-D (D6) | [security §3](../04-target-architecture/security-tenancy.md#3-maker-checker) |
| F-6 | Rounding: currency scale, half-even vs half-up, per product | As each Fineract product is configured today | G-D (D6) | [schedule engine](../05-modules/loan-schedule-engine.md) |
| F-7 | Chart of accounts: confirm the production CoA export and the names of GL ids 5, 9, 30, 32, 31, 24, 6, 10, 7, 8, 19, 33 | Production CoA reproduced | G-D (D2) | [accounting §14](../05-modules/accounting.md) |
| F-8 | Clearing account per payment rail (Remita, IPPIS, Giro, Paystack, ...) | One clearing GL per rail | Before G3 | Processing §3 |
| F-9 | Post-to-first-open-date for back-dated items in closed periods | Off (reject) | Before G3 | ADR-004 |
| F-10 | Fixed-asset, payroll, shareholder and reserve policies (bank tenants) | Minimum rule sets in the specs | Before P7-E | [fixed assets](../05-modules/fixed-assets-amortization.md), [payroll](../05-modules/payroll.md), [shareholders](../05-modules/shareholder-management.md) |
| F-11 | Which entity the unbalanced trial balance in the recovery-team pack belongs to | — | Before D10 | [input review §8](../09-input-reviews/recovery-team-2026-10.md#8-open-decisions-raised-by-this-submission) |

## 3. What you sign off

| Gate | You sign | Evidence you receive |
|---|---|---|
| G3 | The **posting matrix** for lending (every event × accounting rule × role → GL) | Golden journal comparisons against Fineract, by role |
| G4 | Write-off, recovery and provisioning postings | Golden journals; a provisioning run on a sample book |
| G5 | Finance UAT: TB, GL, BS, IS, statements, call-over | UAT evidence pack |
| G5-D | Deposit sub-ledger = GL; native FD mode (with treasury) | Per-account reconciliation |
| G6 per tenant | Opening trial balance and portfolio report at T-25m; any migration exception you accept | [D6 §6](../07-migration-strategy.md#6-financial-reconciliation) reconciliation report |
| G6-G | Opening deposit liability for Giro FDs (with treasury) | [D6 §12.3](../07-migration-strategy.md#123-reconciliation-per-account-exact) |
| G7-E | Depreciation, payroll and dividend runs tie to GL | Run reports vs TB |
| G8-B | Pettysave opening TB, BS, PAR, deposits | [D6 §13.3](../07-migration-strategy.md#133-reconciliation-cut-over-date) |

## 4. How you will work day to day

| Task | How | Permission |
|---|---|---|
| Manual journal | `POST /journalentries` from the back-office UI; checker approves in the inbox | `CREATE_JOURNALENTRY` / `_CHECKER` |
| Reverse a journal | `POST /journalentries/{transactionId}?command=reverse` | same, with checker |
| Entry templates | Accounting rules (`/accountingrules`) | `CREATE_ACCOUNTINGRULE` |
| Month-end close | Run provisioning (`/provisioningentries`), review, post; then `/glclosures` | `FINANCE`, `FINANCE_CONTROLLER` |
| Reports | `/runreports/TrialBalance`, `GeneralLedgerReport`, `BalanceSheet`, `IncomeStatement`, `CashFlow` [A exact names] | `READ_REPORT` |
| Clearing reconciliation | `/runreports/ClearingAccountRecon`; exceptions in the reconciliation queue | `FINANCE` |

Roles: `FINANCE` (maker) and `FINANCE_CONTROLLER` (checker), per [security §2](../04-target-architecture/security-tenancy.md#2-authorization-rbac-with-fineract-style-permission-codes). A user can never approve their own command.

## 5. Things that will look different from LendLot

- Write-offs are booked in the CBA (today they are only a flag in veend-tenant), so loss and allowance accounts will move once M3 ships.
- Duplicate repayments that LendLot used to double-post are stopped; expect fewer suspense items.
- Accruals stop for written-off loans (LendLot keeps accruing on them today, DF-04).
