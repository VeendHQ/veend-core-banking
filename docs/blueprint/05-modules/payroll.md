# Module: Payroll

> Phase: **P7-E** · Priority: P2 · Status: Spec draft
> Capability: **Finance ops** · Build depth: **minimum: GL-integrated register, period runs and journals; not an HR system** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md), decided 2026-11-21)
> Scope origin: F-55 ([register](../03-gap-analysis/recovery-team-feature-register.md)); guide §3.7 "connect approved payroll journals to the GL; separately track salaries, deductions, taxes, liabilities and bank payments"; TB staff-cost and payroll-liability GLs (salary, housing, transport, 13th month, PAYE payable, pension payable, NHF, NHIS, HMO) [V]
> Fineract reference: none

## 1. Overview & business purpose

This module runs the bank tenant's **own staff payroll**, not borrower payroll lending: earnings, deductions, statutory taxes and contributions, net pay to staff accounts, and the GL journal, with liabilities tracked until they are remitted.

## 2. Functional requirements

| ID | Requirement |
|---|---|
| FR-PRL-01 | Employee master: staff id, grade, branch, cost centre, bank/CASA account, TIN, PFA and RSA PIN, NHF/NHIS ids |
| FR-PRL-02 | Pay elements: earnings (basic, housing, transport, utility, meal, dressing, entertainment, leave, 13th month, bonus) and deductions (PAYE, pension employee 8%, NHF 2.5%, NHIS, HMO, staff-loan repayments, cooperative) [A current statutory rates]; employer contributions (pension 10%) |
| FR-PRL-03 | Payroll run per month: calculate → review → approve (maker-checker) → post the journal → pay net salaries (internal CASA credit or NIBSS bulk) → payslips |
| FR-PRL-04 | **PAYE computation** per the Nigerian personal income tax schedule (consolidated relief, bands) [A: current law] |
| FR-PRL-05 | **Staff loan deductions** link to the staff-loan product in the loan module (repayment posted per run) |
| FR-PRL-06 | Liability remittance: PAYE to the state IRS, pension to PFAs, NHF, NHIS. A payment clears the payable GL |
| FR-PRL-07 | Reports: payroll register, payslips, statutory schedules, cost by branch/cost centre |

## 3. Features & sub-features

Employee master · pay elements · runs · PAYE · pension/NHF/NHIS · staff-loan deductions · net pay · remittances · payslips and reports.

## 4. Business rules & validations

| ID | Rule | Enforced at |
|---|---|---|
| BR-PRL-01 | One approved run per `(period, pay_group)`; a second run for the same period is a correction run that carries explicit adjustment elements | `payroll_run` unique key |
| BR-PRL-02 | Net pay ≥ 0. Deductions are capped at gross and the shortfall is carried as an arrears element into the next run | Calculator |
| BR-PRL-03 | Payroll data is restricted to HR and finance roles. Salary lines are excluded from general audit views, but every access is itself audited | IAM, audit |
| BR-PRL-04 | PAYE is computed from a **versioned** tax table effective for the period; the run records the table version so it can be reproduced | `PayrollCalculator` |
| BR-PRL-05 | Statutory rates (pension 8% / 10%, NHF 2.5%, NHIS) are configuration with effective dates [A current law]; a run uses the rates effective on its period end | Configuration |
| BR-PRL-06 | Run status machine: `DRAFT → CALCULATED → APPROVED → POSTED → PAID`. Reversal is allowed before `PAID` only; after payment, corrections go through the next run | Kernel status-machine infrastructure |
| BR-PRL-07 | The payroll journal balances by construction: Σ earnings + Σ employer contributions = Σ payables + net pay | Posting request |
| BR-PRL-08 | Staff-loan deductions post as loan repayments through loan-transactions with the run reference; a deduction cannot exceed the loan's outstanding | Loan-transactions command |
| BR-PRL-09 | Net pay is credited to internal CASA accounts atomically with the run posting, or sent as a bulk payment through the single payment lifecycle. One payment per `(run, employee)` | Unique key, payments |
| BR-PRL-10 | Joiners and leavers are pro-rated by calendar days in the month [A] | Calculator |
| BR-PRL-11 | A statutory remittance clears its payable GL up to the balance; a remittance cannot overpay the payable | Remittance command |
| BR-PRL-12 | An employee must be linked to an active staff record; terminated staff receive a final run only | Command validation |

## 5. Data model

```sql
CREATE TABLE employee (id BIGSERIAL PRIMARY KEY, staff_id BIGINT REFERENCES staff(id), grade TEXT, office_id BIGINT, cost_centre TEXT,
  pay_account_id BIGINT, tin_enc BYTEA, pfa TEXT, rsa_pin_enc BYTEA, status TEXT);
CREATE TABLE pay_element (code TEXT PRIMARY KEY, type TEXT CHECK (type IN ('EARNING','DEDUCTION','EMPLOYER')), formula TEXT, gl_account_id BIGINT, taxable BOOLEAN);
CREATE TABLE employee_pay_element (employee_id BIGINT, element_code TEXT, amount NUMERIC(19,6), from_date DATE, to_date DATE);
CREATE TABLE payroll_run (id BIGSERIAL PRIMARY KEY, period DATE, pay_group TEXT, status TEXT, journal_entry_id BIGINT, UNIQUE (period, pay_group));
CREATE TABLE payroll_line (run_id BIGINT, employee_id BIGINT, element_code TEXT, amount NUMERIC(19,6), PRIMARY KEY (run_id, employee_id, element_code));
```

## 6. API endpoints

> All paths are under `/fineract-provider/api/v1` and follow Apache Fineract **as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)): headers `Fineract-Platform-TenantId` and `Idempotency-Key`, `?command=` transitions, the `CommandProcessingResult` envelope, `ApiGlobalErrorResponse` errors, `dateFormat`/`locale` bodies and `[y,m,d]` dates. **[Extension]** marks resources Fineract does not have; they follow the [extension conventions](../04-target-architecture/api-design.md#3-extension-conventions). **[A version]** marks items whose exact path or verb depends on the Fineract release pinned by D12.

| Endpoint | Source | Notes |
|---|---|---|
| `GET/POST/PUT /employees`, `/employees/{id}`, `GET /employees/template` | [Extension] | Linked to `/staff`; restricted roles |
| `GET/POST/PUT /payelements`, `/payelements/{code}` | [Extension] | Earnings, deductions, employer contributions, GL mapping, taxable flag |
| `PUT /employees/{id}/payelements` | [Extension] | Per-employee amounts with effective dates |
| `POST /payrollruns` (`{period, payGroup}`), `GET /payrollruns/{id}`, `GET /payrollruns/{id}/lines`, `GET /payrollruns/{id}/payslips` | [Extension] | Calculated preview |
| `POST /payrollruns/{id}?command=calculate|approve|post|pay|reverse` | [Extension] commands | Maker-checker on `approve`; `pay` credits CASA or creates `/payments` bulk |
| `POST /statutoryremittances` (`{type: PAYE|PENSION|NHF|NHIS, period, amount}`), `?command=pay` | [Extension] | Clears the payable GL |
| `GET /taxes/component`, `GET /taxes/group` | Fineract [V] | Tax components reused for WHT configuration |
| `GET /runreports/PayrollRegister`, `/runreports/StatutorySchedule?R_type=` | Fineract [V] mechanism |  |

## 7. Service-layer responsibilities

`PayrollCalculator` (pure, with a versioned tax-table module), run commands, `NetPayDisbursement` (CASA credits or [payments](payments-transfers-bills.md) bulk).

## 8. Dependencies

organisation (staff, branches), accounting, savings-current-accounts, loan-transactions (staff loans), payments-transfers-bills.

## 9. Integration requirements

Optional HRIS import; PFA/IRS remittance files [A].

## 10. Authorization & permissions

`MANAGE_PAYROLL`, `APPROVE_PAYROLL` (`_CHECKER`), `VIEW_PAYROLL` (restricted).

## 11. Transactional & accounting implications

Run posting: Dr staff-cost expense GLs per element / Cr SALARIES_PAYABLE, PAYE_PAYABLE, PENSION_PAYABLE, NHF_PAYABLE, NHIS_PAYABLE, STAFF_LOAN (repayments via the loan module). Net pay: Dr SALARIES_PAYABLE / Cr SAVINGS_CONTROL or NIBSS settlement. Remittance: Dr *_PAYABLE / Cr bank.

## 12. Error handling & edge cases

Mid-month joiners and leavers (pro-rate); retroactive pay changes (arrears element); a reversed run is only allowed before payment.

## 13. Testing requirements

PAYE table tests against published examples; run-to-GL tie-out; idempotent payment.

## 14. Implementation status & outstanding gaps

Not implemented. [A] Whether payroll is currently in BankOne or an external HR system; statutory rates in force.
