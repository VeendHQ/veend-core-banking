# Hand-off: Internal Audit

> **Audience:** internal audit and external auditors. **Your role:** independent assurance that the controls described here exist and work. You need read access only.

## 1. Controls you can test

| Control | How it works | How to test it |
|---|---|---|
| Complete audit trail | Every state change is a command recorded in `command_log` with actor, maker, checker, payload hash, result and timestamps | Pick any journal line → its command → actor and approval |
| Tamper evidence | `command_log` is hash-chained and verified daily; a broken chain raises a P1 alert | Ask for the last verification result; attempt to locate a gap |
| Four-eyes | Maker-checker per permission with amount thresholds; maker cannot approve own command; approval re-validates current state | Sample approved items; confirm maker ≠ checker |
| Append-only ledger | No updates or deletes on journal tables (DB grants); corrections are linked reversals | Sample reversals; confirm each references its original |
| Balanced books | Deferred DB constraint rejects any unbalanced journal at commit; daily trial-balance check | Run the trial balance for any date |
| Period closure | Nothing posts into a closed period | Attempt a back-dated posting in UAT |
| Sub-ledger = GL | Daily reconciliation controls with exceptions, owners and ageing | Review the exceptions register and resolutions |
| Exactly-once | Idempotency keys and unique external references | Review duplicate-callback UAT evidence |
| PII protection | BVN/NIN encrypted; PII reads logged | Sample the PII access log |
| Segregation by office | Users see only their office subtree | Test with a branch user |
| Regulatory reproducibility | Return runs keep file hash, mapping version and source row counts | Regenerate a past return and compare the hash |

## 2. What you receive

- The `AUDITOR` role: read-only everything, including the audit log ([security §2](../04-target-architecture/security-tenancy.md#2-authorization-rbac-with-fineract-style-permission-codes)).
- `GET /audits` and `GET /audits/{id}` for command history with before/after diffs.
- The daily call-over report (every manual posting with maker, checker, terminal and narration).
- UAT evidence packs for every go-live, and the migration reconciliation reports with each accepted exception and its approver.
- Read-only reporting views (`rpt_views`) on the replica for your own analytics.

## 3. What we ask of you

| # | Item | Due |
|---|---|---|
| IA-1 | Review this control list and add any control your audit programme requires | Before G3 |
| IA-2 | Observe one tenant cut-over (go/no-go meetings and reconciliation) | First G6 |
| IA-3 | Review the BankOne migration reconciliation and the 761 resolution | G8-B |
