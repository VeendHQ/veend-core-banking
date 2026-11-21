# Hand-off: Branch and Teller Staff (bank tenants)

> **Audience:** tellers, head tellers, branch managers and branch operations at bank tenants such as Pettysave MFB. **Applies from:** phase P6-B, after the bank's migration (G8-B). Lender and treasury tenants have no tellers.

## 1. Your day in Fineract-Mod

| Step | What you do | System behaviour | Rule |
|---|---|---|---|
| Open | Head teller allocates your opening cash from the vault to your till | Cashier allocation (`/tellers/{id}/cashiers/{cashierId}/allocate`) posts vault → till | You can transact only in an open session; one open session per teller (BR-TLR-01) |
| Serve | Cash deposit, cash withdrawal, loan repayment in cash | Posts to the customer's account and your till in one entry; records teller, session, branch and terminal | Above your limit, a supervisor must approve (FR-TLR-04) |
| Manage cash | Sell excess cash to the vault, or buy more | Vault ↔ till movement, both legs together | A till cannot go negative; above its maximum you are prompted to sell to the vault (BR-TLR-02) |
| Close | Count cash by denomination and record the count | System compares count with till balance | You cannot close until any difference is approved and posted to overage or shortage (BR-TLR-03) |
| Settle | Head teller settles your till back to the vault | Cashier settlement (`.../settle`) | — |

## 2. Branch manager duties

- Approve over-limit transactions and teller differences.
- Review the branch call-over and teller positions daily.
- Confirm inter-branch balances net to zero at end of day; a difference raises an exception (BR-TLR-04).
- Approve vault ↔ bank cash movements within the branch limit.

## 3. Roles

| Role | Can do |
|---|---|
| `TELLER` | Cash transactions in own session; view own till position |
| `HEAD_TELLER` | Allocate and settle tills; vault movements within limit |
| `BRANCH_MANAGER` | Approve over-limit items and differences; branch reports. Other branches' data is not visible |

## 4. What we need from you

| # | Item | Due |
|---|---|---|
| B-1 | Number of branches, tellers and vaults; cash limits per teller, till maximums and vault limits | Before P6-B (with D10) |
| B-2 | Current BankOne teller procedures and forms, so screens follow your practice | Before P6-B |
| B-3 | UAT testers per branch | Before G6-B |
| B-4 | Denomination list in use | Before P6-B |

## 5. UAT you run

Open and close a session with a difference; cash deposit and withdrawal within and above limit; loan repayment in cash; vault ↔ till movements; inter-branch deposit (customer of another branch); end-of-day branch reconciliation equal to zero.

## 6. At cut-over

BankOne postings freeze over a weekend. Before you open on Monday, your till and vault balances are loaded and reconciled to BankOne's final positions. Your first task on Monday is to count and confirm your opening cash.
