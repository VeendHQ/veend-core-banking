# Hand-off: Integration Teams (veend-tenant and Giro)

> **Audience:** engineers and leads of `veend-tenant` (lending platform) and `bill-payment-portal` (Giro, fixed deposits and wallet). **Key decision for you:** Fineract-Mod serves the **Apache Fineract REST API as-is** ([ADR-012](../04-target-architecture/adr/ADR-012-fineract-api-as-is.md)). Your existing Fineract clients keep working.

## 1. What changes for you

| Area | veend-tenant | Giro |
|---|---|---|
| Base URL | `Accesstokens.config.lendlotBaseUrl` points at Fineract-Mod, per tenant | `config.CBABaseURL` points at Fineract-Mod |
| Credentials | New Basic credentials per tenant (service client), or OAuth2 client credentials if you move to bearer tokens | Same |
| Headers | Unchanged: `Fineract-Platform-TenantId`, `Content-Type`. Recommended: `Idempotency-Key` on every money-moving POST | Same |
| Paths, bodies, responses | Unchanged: every live endpoint in [D2.2 §2](../02-current-state/lendlot-endpoint-inventory.md#2-live-endpoints-must-be-served-as-is-by-the-fineract-mod-api-adr-012) | Unchanged: every endpoint in [D2.7 §4](../02-current-state/fixed-deposits-current-state.md) |
| Ids | Unchanged: client, loan, product, charge and transaction ids are migrated as-is | Unchanged: savings account ids of in-flight FDs keep answering |
| Code change required to cut over | **None** (phase M0) | **None** for the cut-over; G2/G3 add value afterwards |

## 2. Intentional behaviour differences (stricter than LendLot)

These are the only visible differences. Each has a contract test. Source: [D6 §4](../07-migration-strategy.md#4-api-compatibility-considerations) and [api-design §4](../04-target-architecture/api-design.md#4-differences-from-apache-fineract-all-additive-or-stricter).

| Situation | LendLot today | Fineract-Mod |
|---|---|---|
| Same repayment posted twice within 24 h (same loan, amount, date, note, payment type) without `externalId` or `Idempotency-Key` | Posts twice | Returns the first result with `x-served-from-cache: true` |
| Same `Idempotency-Key` with a different body | n/a | 409 |
| Duplicate arrives while the first is still executing | n/a | 425 (retry later) |
| `editDisbursements` with a malformed body | Accepted and ignored | 400 |
| Repayment on a written-off loan | Rejected | Posted as a recovery payment |
| Online command on a loan during its COB partition | 409 | 409 after up to 3 s wait (same code) |
| Error message text | Fineract's | Same structure and codes; wording may differ |

## 3. What we need from you

| # | Item | Due | Reference |
|---|---|---|---|
| I-1 | Scrubbed `APICalls` samples, ≥ 200 per live endpoint, for the contract suite (no credentials, no PII) | G-D (week 3) | Roadmap D5, D8 |
| I-2 | Confirmation of the payroll-deduction calendar (Remita, IPPIS) so cut-over avoids deduction days | Before G6 | D6 §8 [A] |
| I-3 | A staging environment of veend-tenant and Giro that we can point at Fineract-Mod staging | G5 | Roadmap P5 |
| I-4 | A named on-call engineer for each cut-over window and the 30-day hypercare | Before each cut-over | D6 §8 |
| I-5 | veend-tenant: pause and resume of clock jobs per tenant (`requeryDisbursement`, `pushRepayments`, repayment sweeps) during cut-over | Each cut-over | D6 §8 |
| I-6 | Giro: pause and resume of FD jobs (`dailyCheckLoanAccounts`, `postInterestOn*`, `processDraftOnlendingFunds`, `retryPendingOnlendingDisburseLoan`) | G6-G | D6 §12.5 |
| I-7 | A webhook endpoint that verifies HMAC signatures, for events (optional for M0, required for M4 and G3) | Before M4 / G3 | [events](../05-modules/events-notifications.md) |

## 4. Recommended change packages (independent of cut-over)

All use the **same Fineract API**; there is no new API to learn.

| Package | What | Value | Ship on LendLot first? |
|---|---|---|---|
| **M1** client hygiene | Stateless client; redact auth headers in `APICalls`; verify TLS; no default credentials; delete dead methods | Security | Yes |
| **M2** references and dates | Send `externalId` on create; send the real `transactionDate`/`actualDisbursementDate`, the right `paymentTypeId`, `externalId = provider reference` and an `Idempotency-Key` on money calls; book with one `POST /batches?enclosingTransaction=true` | Fixes DF-01, DF-02, DF-05, DF-12 | Partly |
| **M3** credit events | Write-off with `?command=writeoff`, recoveries with `?command=recoverypayment`, Vida repayments posted | Fixes DF-04, DF-09 | Yes |
| **M4** event-driven mirror | Subscribe to `/hooks` events (`loan.repayment_posted`, `loan.closed`, `loan.overdue`, ...) instead of polling `getLoan` and the Aging report | Removes polling load and float maths | No |
| **G1** Giro hygiene | Stateless client; redact logs; remove secret defaults; delete dead methods | Security | Yes |
| **G2** CBA-reported FD money | Report each funding (`/fixeddepositaccounts/{id}/transactions?command=deposit`), deployment and payout settlement with `externalId` | Books the deposit liability | No |
| **G3** CBA-driven payouts | Read the payout worklist `GET /fixeddepositaccounts/payouts?status=DUE` and `deposit.*` events instead of computing interest in Giro | One source of truth for investor figures | No |

M5 (a "native API" migration) is **cancelled**: ADR-012 makes the Fineract API permanent.

## 5. Cut-over: your part

| When | You do |
|---|---|
| C-14d to C-0 | Nothing visible: Fineract-Mod runs in shadow behind a proxy; your traffic still goes to LendLot |
| T-60m | Pause the tenant's clock jobs; drain the tenant's queues |
| T-20m | Nothing: the proxy flips primary to Fineract-Mod |
| T-15m | Watch smoke tests with QA; confirm dashboards look unchanged |
| T-0 | Resume jobs |
| T+1d to T+30d | Report anything unusual immediately; LendLot keeps a shadow copy so rollback loses no data |

Giro's FD cut-over follows [D6 §12.5](../07-migration-strategy.md#125-cut-over): pause FD jobs, final delta, finance signs the opening liability, switch base URL, enable G2/G3 by flag.

## 6. Acceptance you sign

- Lender operations (veend-tenant side): dashboard figures unchanged after cut-over (D6 §10 step 5).
- Giro: investor-facing figures for in-flight FDs unchanged (legacy calculation mode, G5-D).

## 7. Support model after go-live

- Status and incidents: the operations channel agreed at G5; P1 incidents page the Fineract-Mod on-call.
- API questions: the pinned Fineract OpenAPI document is the reference; extensions are tagged `x-fineract-mod-extension` in our OpenAPI.
- An optional typed client, `@veend/cba-client`, is generated from the same OpenAPI. Using it is not required.
