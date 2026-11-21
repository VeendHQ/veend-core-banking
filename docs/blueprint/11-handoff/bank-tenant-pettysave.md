# Hand-off: Bank Tenant Management (Pettysave MFB)

> **Audience:** Pettysave's managing director, head of finance, head of operations, compliance officer and IT lead. **Your role:** you provide access to your BankOne data and policies, resolve open regulatory items, test with your staff, and approve your migration.

## 1. What Fineract-Mod gives Pettysave

Every feature in the recovery team's documents, delivered as a full microfinance-bank core: customers and KYC tiers; savings, current, target and term deposits; loans with collateral, guarantors, restructuring and recovery cases; posting desk with batches and approvals; tellers, vaults and branches; NIBSS transfers, bills and mandates; cards through a processor; fixed assets, payroll and shareholders; CBN, NDIC, AML and credit-bureau reporting; reconciliation with exception management. Commodity features (cards, payroll, shareholders, fixed assets, teller, CASA extras) are built to the rule set CBN and your UAT need, not beyond.

## 2. What we need from you

| # | Item | Due | Why |
|---|---|---|---|
| P-1 | **BankOne data access route** (database, API or full exports) and the data dictionary | D10, before P6-A | The source of truth must be BankOne data, not report exports |
| P-2 | Product catalogue with interest, charges, tenors and GL mappings for savings, current, term, target and loans | D10 | Product configuration |
| P-3 | Entry-code catalogue, branches, tellers, vaults and cash limits | D10 | Posting desk and branch setup |
| P-4 | Provider contracts: NIBSS route, Entrazact, PurePay, card processor | Deferred (D11) | Payment adapters |
| P-5 | **Resolution of the CBN 761 vs PAR classification difference** with your finance and compliance | Before G7-G, ideally now | ~₦100m potential provision gap (R-REG-01) |
| P-6 | Which entity the unbalanced trial balance in the recovery-team pack belongs to | Before D10 closes | Data quality |
| P-7 | Fixed-asset register, shareholder register (₦200m ordinary, ₦92m deposit for shares), reserve policies | Before P7-E | Opening balances |
| P-8 | KYC tier limits in force, dormancy and escheat periods, WHT treatment | Before P6-A | CASA rules |
| P-9 | Named UAT testers per function and per branch | Two weeks before each banking gate | Acceptance |
| P-10 | Regulator notification plan for the core-system change | Before G8-B | Compliance |

## 3. How the migration works

1. **Discovery (D10):** we map your BankOne data to Fineract-Mod and size the work.
2. **Rehearsals:** full loads into staging, reconciled to BankOne: trial balance by GL code, balance sheet and MMFBR 300, loan book per loan, every deposit account, teller and vault positions, deposit control GLs, CBN returns ([D6 §13](../07-migration-strategy.md#13-bankone-pettysave-mfb-migration)).
3. **Weekend cut-over:** BankOne postings freeze; final extract and load; reconciliation; switch NIBSS routing, card processor mapping, USSD and channels; smoke tests (teller cash, NIP in and out, loan repayment, statements); go-live.
4. **Continuity for your customers:** account numbers (NUBAN), cards, mandates and standing instructions keep working; statements show history across the cut-over.
5. **BankOne stays read-only** for the agreed retention period.

## 4. What you sign off

| Gate | Signed by | What |
|---|---|---|
| G6-A..G6-C | Head of operations, branch managers | Banking UAT |
| G7-G | Compliance officer | Regenerated 30-Sep-2026 returns reconciled or explained |
| G8-B | Head of finance, compliance officer, managing director | Opening TB, BS, PAR, deposits and returns; go/no-go |

## 5. Your staff

Branch and teller staff: see [branch-teller](branch-teller.md). Finance: [finance-accounting](finance-accounting.md). Compliance: [compliance-risk-regulatory](compliance-risk-regulatory.md). Recovery: [recovery-collections-team](recovery-collections-team.md).
