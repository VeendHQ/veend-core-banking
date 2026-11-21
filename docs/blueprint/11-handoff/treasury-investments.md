# Hand-off: Treasury and Investments (Fixed Deposits)

> **Audience:** treasury, the investments product owner and Giro operations. **Your role:** you decide fixed-deposit policy, you own the investor liability, and you approve the opening deposit book.

## 1. What changes

- Today Giro computes FD interest in its own code and the deposit liability is **not on any ledger** (FD-01). Fineract-Mod books every funding, accrual, payout, maturity and deployment, using Fineract's fixed-deposit model as-is (`/fixeddepositproducts`, `/fixeddepositaccounts`) plus three extensions: payout schedule, payout worklist and deployment records.
- **In-flight deposits keep Giro's exact arithmetic** until maturity (legacy calculation mode), so no investor sees a changed figure. New deposits use the native mode you approve.
- Giro keeps moving the money. The CBA tells Giro what is due (`GET /fixeddepositaccounts/payouts?status=DUE`) and records what was paid.

## 2. Decisions we need from you (D9 workshop, due G-D)

| # | Decision | Why it matters | Reference |
|---|---|---|---|
| T-1 | Balance-sheet owner of investor deposits: Veend treasury entity or the lender tenant | Decides which tenant's ledger carries the liability | [fixed-deposits §14](../05-modules/fixed-deposits.md) |
| T-2 | Interest starts at funding date or deployment date (today: deployment) | Investors currently earn nothing between funding and deployment | same |
| T-3 | Meaning of tenure `'2'` (2 days or 2 months) | Maturity dates of existing products | FD-03 |
| T-4 | Premature closure: allowed? penalty rate? | Not offered today | same |
| T-5 | Withholding tax on interest | Payout amounts and a WHT payable | same |
| T-6 | Quarter definition for quarterly payouts (calendar or anniversary) | Payout dates | same |
| T-7 | Whether the Giro **wallet** ledger also moves into Fineract-Mod | Scope of P6-A and G4 | FR-SAV-14 |
| T-8 | Native calculation mode for new deposits (day count, rounding) | Golden tests and investor statements | [fixed-deposits](../05-modules/fixed-deposits.md) |

## 3. What you sign off

| Gate | You sign | Evidence |
|---|---|---|
| G5-D | Legacy mode equals Giro's figures exactly on ≥ 500 real accounts; native mode approved | Golden comparison report |
| G6-G | Opening deposit liability and accrued interest per account (with finance) | [D6 §12.3](../07-migration-strategy.md#123-reconciliation-per-account-exact) |

## 4. How you will work

| Task | How |
|---|---|
| Configure products and rate charts | `/fixeddepositproducts`, `/interestratecharts` (maker-checker) |
| See what is due | Payout worklist (`/fixeddepositaccounts/payouts?status=DUE`) or the `deposit.payout_due` event |
| Confirm a payout was paid | Giro settles it with `?command=settle` and the transfer reference |
| Record a deployment to on-lending | Deployment record on the account (extension), linked to the lender-tenant loan |
| Premature closure | `?command=calculatePrematureAmount`, then `?command=prematureClose` (checker) |
| Reports | Deposit register, maturity pipeline, accrued interest, cost of funds (`/runreports/...`) |

## 5. Cut-over

Giro's FD jobs pause for about 30 minutes, the final delta is loaded, you and finance sign the opening liability, then Giro switches its base URL ([D6 §12.5](../07-migration-strategy.md#125-cut-over)). Until the first CBA-computed payout is settled, Giro can revert with no data loss.
