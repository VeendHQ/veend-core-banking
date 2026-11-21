# Hand-off: Operations and Back Office

> **Audience:** loan operations officers, operations supervisors (checkers), the posting desk, reconciliation analysts and whoever watches the end-of-day. **Your role:** you run the daily processes, approve other people's work, and resolve exceptions.

## 1. What changes for you

- **One approvals inbox** for everything that needs a second pair of eyes: reversals, manual postings, batches, write-offs, waivers, payments. A maker can never approve their own item, and an approval re-checks the account's current state before it executes.
- **Reversals are by reference**, not by matching amounts. Every reversal posts an exact mirror of the original and is linked to it.
- **Duplicates are stopped**, not cleaned up afterwards. A repeated provider callback or a re-uploaded file produces one posting.
- **Pending or failed payments never change a balance.** They show as pending or failed in reports until the rail confirms them.
- **Exceptions are a queue with owners and ageing**, never a silent adjustment.
- **End-of-day (COB) runs by itself** and is monitored; if it fails, it resumes from where it stopped.

## 2. Roles

| Role | Can do | Reference |
|---|---|---|
| `OPS_OFFICER` | Read everything in scope; initiate reversals, write-offs, waivers, manual postings and batch uploads (maker) | [security §2](../04-target-architecture/security-tenancy.md#2-authorization-rbac-with-fineract-style-permission-codes) |
| `OPS_SUPERVISOR` | Approve or reject the above (checker) | same |
| `RECON_ANALYST` | Work reconciliation exceptions; propose corrective journals linked to an exception | [reconciliation](../05-modules/reconciliation-exceptions.md) |
| `COB_OPERATOR` | View COB runs; retry failed partitions; never edit data | [cob-jobs](../05-modules/cob-jobs.md) |

Data scope follows your office: a branch user sees only that branch's subtree.

## 3. Daily procedures

| When | Procedure | Where in the system | Rule |
|---|---|---|---|
| Start of day | Check last night's COB: all partitions green, business date advanced | Jobs run history; COB run status report | A failed partition is retried, not skipped (BR-COB) |
| Start of day | Check the control dashboard: loan sub-ledger = GL, deposit sub-ledger = GL, trial balance = 0 | Reconciliation controls | Any difference > ₦0.00 is a high-severity exception; a TB difference is a P1 incident (BR-REC-04) |
| During the day | Approve items in the inbox within SLA | Maker-checker inbox (`/makercheckers`) | Pending items expire after 72 h by default |
| During the day | Reverse a mistaken posting | Find the transaction by reference; request reversal with a reason; supervisor approves | A transaction cannot be reversed twice (BR-PST-05) |
| During the day | Upload a batch (repayments, credits, journals) | Batch upload with control count and total; preview; submit | File hash must be unique; control totals must match (BR-PST-03) |
| Daily, after COB | Work new reconciliation exceptions | Exceptions queue | Unposted receipt after T+1; unsettled posting after the rail's lag; clearing drift (BR-REC-01..03) |
| Daily | Call-over: review every manual posting with maker, checker and narration | `/runreports/CallOver` | Sign off the call-over for the business date |
| Month end | Support finance's close: clear exceptions, confirm no pending approvals | — | Nothing posts into a closed period |

## 4. What we need from you

| # | Item | Due | Reference |
|---|---|---|---|
| O-1 | Maker-checker thresholds per command and amount, with finance | G-D (D6) | Security §3 |
| O-2 | Per-role transaction limits (amount ceilings) | Before G3 | RT-10 |
| O-3 | Exception SLAs and owners per exception type | Before G5 | [reconciliation §14](../05-modules/reconciliation-exceptions.md) |
| O-4 | Settlement lag per rail (for example Remita T+2) and statement formats | Before G5 | same |
| O-5 | Named users for each role, and UAT testers | Before G5 | [qa-uat](qa-uat.md) |
| O-6 | Runbook reviewers: COB failure, webhook backlog, reversal, closed-period posting | G5 | [operations §4](../04-target-architecture/operations.md#4-runbooks-to-produce-p5p6) |

## 5. UAT you run (from the recovery-team pack)

Disbursement · repayment · duplicate upload · reversal · pending and failed payment · statement · loan book · trial balance · historical report rerun. Each scenario needs retained evidence: transaction reference, before and after balances, GL entries, report output, exception log ([qa-uat](qa-uat.md)).

## 6. Cut-over duties

Pause and resume of jobs is done by engineering and the integration teams. Your part: confirm no items are pending in the inbox at T-60m, watch the dashboards during the smoke tests at T-15m, and report anything that looks different during the 30-day hypercare.
