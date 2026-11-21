# Hand-off: Recovery and Collections Team

> **Audience:** recovery officers, recovery supervisors, external agency managers and the recovery team that submitted the CBA notes. **Your role:** you work delinquent loans to cure or recovery; you never change balances directly.

## 1. What you asked for, and where it is

| Your request | Delivered by | Phase |
|---|---|---|
| Exact loan balance definitions (`principalNotYetDue`, `principalPastDue`, `totalPrincipalOutstanding`, `interestPastDue`, `feesUnpaid`, `totalOutstanding`, `arrearsAmount`, `daysPastDue`, `classification`, `eclStage`) | Loan read model (RT-04) | P3 |
| CBN prudential classification and provisioning | One Credit-risk classification engine, also used by PAR and CBN returns | P4 |
| Case management: assignment, calls, visits, promises to pay, escalation | [recovery-collections](../05-modules/recovery-collections.md) | P7-R |
| Collateral and guarantors on the case | [collateral-guarantors](../05-modules/collateral-guarantors.md) | P7-R |
| Restructuring with history preserved | [restructuring-rescheduling](../05-modules/restructuring-rescheduling.md) | P7-R |
| Statements and reports with metadata, call-over, reconciliation | [reporting](../05-modules/reporting.md), [reconciliation](../05-modules/reconciliation-exceptions.md) | P5 |
| UAT pack as a go-live gate | [qa-uat](qa-uat.md) | P5 onward |

Until P7-R, veend-tenant's existing recovery-agent assignment keeps running; it reads arrears from Fineract-Mod exactly as it reads them from LendLot today.

## 2. The one rule

**Nothing in recovery can change a loan balance** (BR-RCV-01). A promise to pay is a note, not a payment. Balances change only when a repayment is posted, a recovery is posted after write-off, a restructure is approved, or a write-off is approved. This is tested on every release.

## 3. How cases work

| Step | What happens | Rule |
|---|---|---|
| Open | A case opens automatically when a loan crosses the DPD threshold, or you open one manually | One open case per loan; a cured loan that relapses reopens the same case (BR-RCV-05) |
| Bucket | The case bucket is the Credit-risk classification, never recomputed in recovery | BR-RCV-06 |
| Assign | Rules by bucket, branch, product and amount, within each officer's capacity | Reassignment needs a reason (BR-RCV-07) |
| Work | Log calls, SMS, visits (with location), letters; set the next action date | Activities are append-only; corrections are new entries (BR-RCV-10); contact hours enforced (BR-RCV-03) |
| Promise to pay | Record amount and date; at COB on the date plus grace it is marked kept or broken | A broken promise escalates (BR-RCV-02) |
| Escalate | Legal, collateral realisation, guarantor call, restructure proposal | Realisation needs a checker (BR-RCV-08) |
| Commission | Calculated only on posted recoveries; clawed back if the recovery is reversed | BR-RCV-09 |
| After write-off | The case continues as recovery after write-off | BR-RCV-12 |

## 4. Roles

| Role | Can do |
|---|---|
| `RECOVERY_OFFICER` | Work assigned cases: activities and promises to pay |
| `RECOVERY_SUPERVISOR` | Assign and reassign; escalate; approve commissions |
| `RECOVERY_AGENCY` (external, API) | Read balances of assigned cases; write activities and promises only (BR-RCV-11) |

Every view of a borrower's personal data from a case is logged (BR-RCV-04).

## 5. What we need from you

| # | Item | Due |
|---|---|---|
| RC-1 | DPD threshold for opening a case, per product (default 1 day proposed) | Before P7-R |
| RC-2 | Assignment rules and officer capacities | Before P7-R |
| RC-3 | Agency commission rules | Before P7-R |
| RC-4 | Promise-to-pay grace period | Before P7-R |
| RC-5 | Restructuring policy with finance: approval authority, maximum restructures, cure period | Before P7-R |
| RC-6 | Confirmation of the fields you need on the case screen (we adopted guide §8) | Before P7-R |
| RC-7 | UAT testers | Before G7-R |

## 6. Customer data you submitted

The Pettysave files you provided contain customer personal data. They are kept out of version control (`.gitignore`) and are used only for analysis. Please send future samples scrubbed of BVN, phone numbers and addresses.
