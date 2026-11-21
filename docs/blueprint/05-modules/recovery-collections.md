# Module: Recovery and Collections Case Management

> Phase: **P7-R** · Priority: P1 · Status: Spec draft
> Capability: **Credit risk** · Build depth: **full** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Scope origin: F-61 ([register](../03-gap-analysis/recovery-team-feature-register.md)); guide §8 (recovery data model: recovery officer, contact attempts, promises-to-pay, field visits, collateral, recovery status), §9 ("Recovery staff should not reduce principal outstanding merely because a customer promises to pay")
> Existing practice: veend-tenant recovery-agent assignment and commissions (`autoAssignOverdueLoansToRecoveryAgent`, `Loans.recoveryAgent*`, `Cbaloanarrears`; [V] D1.2 §3)
> Fineract reference: none (Fineract has delinquency tags only)

## 1. Overview & business purpose

Case management for delinquent loans: queues by bucket, assignment to recovery officers or agents, contact attempts, promises-to-pay (PTP) with tracking, field visits, escalation (legal, collateral realisation, guarantor call), and recovery performance reporting. Balances are **read-only** here. Money changes only through posted repayments, recoveries or approved restructures and write-offs.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-RCV-01 | Case creation automatically when a loan crosses a DPD threshold (on `loan.overdue` / `loan.delinquency_changed`), or manually |
| FR-RCV-02 | Assignment rules (bucket, branch, product, amount, round-robin, capacity) to recovery officers or external agencies; reassignment with history |
| FR-RCV-03 | Activities: call attempt (outcome code), SMS/email sent, field visit (geo, photo/notes), letter/demand notice; next action date |
| FR-RCV-04 | **Promise-to-pay**: amount, date. Auto-checked against posted repayments (kept/broken). A broken PTP escalates |
| FR-RCV-05 | Case view: the RT-04 balance definitions (principalPastDue, arrearsAmount, totalOutstanding, DPD, classification), contact data, collateral/guarantors, payment history, mandates |
| FR-RCV-06 | Escalations: legal referral, collateral realisation ([collateral-guarantors](collateral-guarantors.md) FR-COL-09), guarantor call, restructure proposal (→ [restructuring](restructuring-rescheduling.md) request) |
| FR-RCV-07 | Recovery status (`OPEN, CONTACTED, PTP, PARTIAL, CURED, ESCALATED, WRITTEN_OFF, RECOVERED, CLOSED`); auto-close on cure or closure |
| FR-RCV-08 | Commissions for agents/officers on recovered amounts (rules per agency), payable via payments. This replaces veend-tenant's ad-hoc commission logic over time |
| FR-RCV-09 | Reports and dashboards: collections by officer and bucket, PTP kept rate, roll rates between buckets, recovery after write-off |
| FR-RCV-10 | API for external recovery tools and analytics (read balances, write activities only) |

## 3. Features & sub-features

Cases · assignment · activities · PTP · case view · escalations · statuses · commissions · reports · external API.

## 4. Business rules & validations

| ID | Rule | Enforced at |
|---|---|---|
| BR-RCV-01 | No endpoint in this capability changes a loan balance, schedule or classification. Money moves only through posted repayments, recoveries, approved restructures or write-offs | Route-table test |
| BR-RCV-02 | A PTP is evaluated at COB on its due date plus grace: kept if matching posted repayments ≥ the promised amount, otherwise broken, which escalates | `PtpEvaluator` COB step |
| BR-RCV-03 | Contact rules follow CBN consumer-protection and debt-recovery guidelines (contact hours, frequency, no harassment) [A]; the activity log enforces the hours window | Activity command |
| BR-RCV-04 | Access to borrower PII from a case is written to the PII access log | PII audit |
| BR-RCV-05 | One open case per loan. A cure closes the case; re-delinquency reopens the same case with `cycle + 1` so history is kept | Unique key, event consumer |
| BR-RCV-06 | Auto-creation threshold (DPD) is configured per product (default 1 [A]). The case bucket always equals the Credit-risk classification output; it is never recomputed here | Event consumer |
| BR-RCV-07 | Each officer or agency has a capacity ceiling; reassignment needs a reason and keeps history | `AssignmentEngine` |
| BR-RCV-08 | Legal referral and collateral realisation need `ESCALATE_RECOVERYCASE`; realisation also needs a checker | Command |
| BR-RCV-09 | Commission is computed only on **posted** recoveries attributable to the case period, paid through the payment lifecycle, and clawed back if the recovery is reversed | `CommissionCalculator` |
| BR-RCV-10 | Activities are append-only; corrections are new activities that reference the original | Schema |
| BR-RCV-11 | The external API's write scope is activities and PTPs only | IAM scopes |
| BR-RCV-12 | A written-off loan's case continues in `RECOVERY_AFTER_WRITEOFF`; recoveries post through the write-off module's recovery transaction | Status machine |

## 5. Data model

```sql
CREATE TABLE recovery_case (id BIGSERIAL PRIMARY KEY, loan_id BIGINT UNIQUE NOT NULL, opened_on DATE, status TEXT, bucket TEXT, assignee TEXT, agency TEXT,
  next_action_on DATE, closed_on DATE, outcome TEXT);
CREATE TABLE recovery_activity (id BIGSERIAL PRIMARY KEY, case_id BIGINT, type TEXT, outcome TEXT, notes TEXT, geo POINT, at TIMESTAMPTZ, by_user TEXT);
CREATE TABLE promise_to_pay (id BIGSERIAL PRIMARY KEY, case_id BIGINT, amount NUMERIC(19,6), due_on DATE, status TEXT, matched_txn_ids BIGINT[]);
CREATE TABLE recovery_assignment_history (case_id BIGINT, assignee TEXT, from_ts TIMESTAMPTZ, to_ts TIMESTAMPTZ, reason TEXT);
CREATE TABLE recovery_commission (id BIGSERIAL PRIMARY KEY, case_id BIGINT, recovered_amount NUMERIC(19,6), commission NUMERIC(19,6), status TEXT, payment_id BIGINT);
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET /recoverycases?bucket=&assignee=&status=&officeId=&offset=&limit=`, `GET /recoverycases/{id}`, `POST /recoverycases` (manual open), `GET /recoverycases/template` | [Extension] | Balances in the case view are read from the loan (read-only) |
| `POST /recoverycases/{id}?command=assign|reassign|escalate|close|reopen` | [Extension] commands | Escalation types: `LEGAL`, `COLLATERAL_REALISATION`, `GUARANTOR_CALL`, `RESTRUCTURE_PROPOSAL` |
| `POST /recoverycases/{id}/activities`, `GET /recoverycases/{id}/activities` | [Extension] | Append-only (BR-RCV-10) |
| `POST /recoverycases/{id}/promisestopay`, `GET .../promisestopay` | [Extension] | Evaluated at COB |
| `POST /recoverycases/{id}/commissions?command=approve|pay` | [Extension] | Paid through `/payments` |
| `/loans/{id}/notes` (`/{resourceType}/{resourceId}/notes`) | Fineract [V] | Free-text notes also visible on the loan |
| `GET /runreports/CollectionsByOfficer`, `/runreports/PTPKeptRate`, `/runreports/RollRates` | Fineract [V] mechanism | Dashboards |

## 7. Service-layer responsibilities

`CaseAutoCreator` (event consumer), `AssignmentEngine`, `PtpEvaluator` (COB step), `CommissionCalculator`.

## 8. Dependencies

loan-lifecycle (read model FR-LN-12/13), cob-jobs, collateral-guarantors, restructuring-rescheduling, writeoff-provisioning, payments-transfers-bills (commission payouts), events.

## 9. Integration requirements

The SMS/telephony provider (Termii is used by veend-tenant [V]); external agency portals via API; Metabase reads `rpt_views`.

## 10. Authorization & permissions

`READ_RECOVERYCASE`, `WORK_RECOVERYCASE` (activities, PTP), `ASSIGN_RECOVERYCASE`, `ESCALATE_RECOVERYCASE`, `APPROVE_COMMISSION` (`_CHECKER`).

## 11. Transactional & accounting implications

None, except commissions: Dr RECOVERY_COMMISSION_EXPENSE / Cr COMMISSION_PAYABLE, then paid via payments.

## 12. Error handling & edge cases

A loan cured and then re-delinquent reopens the same case with a new cycle; a written-off loan's case continues in "recovery after write-off" mode.

## 13. Testing requirements

PTP matching tests; assignment fairness; a guard test that no recovery endpoint can mutate balances (route-table test).

## 14. Implementation status & outstanding gaps

Not implemented. [A] Recovery team's current tooling and the fields it needs (the guide's §8 list adopted); agency commission rules.
