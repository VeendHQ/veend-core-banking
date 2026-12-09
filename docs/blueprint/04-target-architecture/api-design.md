# D3.3 API Design and Versioning

> [R] throughout, except Fineract facts tagged [V]. Decision: [ADR-012](adr/ADR-012-fineract-api-as-is.md), "the Fineract API is the API".

## 1. One API surface

| Surface | Base path | Consumers | Lifetime |
|---|---|---|---|
| **Fineract API, as-is** | `/fineract-provider/api/v1/...` | veend-tenant (unchanged client), Giro (unchanged client), back-office UI, bank channels, partners | Permanent. Versioned by the pinned Fineract release (D12) plus additive extensions |

There is no separate native API. The API layer (ADR-011 layer L4) translates Fineract-shaped requests into commands and command results into Fineract-shaped responses, and contains no business rules. The pinned Fineract OpenAPI document is the contract; our OpenAPI document is generated from the route schemas and must be a compatible superset (every Fineract path and field we serve, with the same types, plus marked extensions).

## 2. Conventions that are Fineract's (kept exactly)

| Concern | Convention | Source |
|---|---|---|
| Tenant | `Fineract-Platform-TenantId` header on every request; it must match the principal's tenant | [V] `CommandConstants.COMMAND_HTTP_HEADER_TENANT_ID` |
| Auth | HTTP Basic via `POST /authentication` (returns `base64EncodedAuthenticationKey`, permissions) and OAuth2 bearer tokens. Basic is limited to allow-listed service clients with IP allowlists; OAuth2 is recommended for new clients | [V] `/v1/authentication`, Fineract OAuth2 resource-server mode |
| State transitions | `POST /{resource}/{id}?command=<verb>` (for example `approve`, `disburse`, `undoapproval`, `reject`, `writeoff`, `recoverypayment`, `activate`, `close`, `prematureClose`) | [V] `@QueryParam("command")` |
| Result envelope | `{commandId, officeId, clientId, loanId, savingsId, resourceId, subResourceId, transactionId, changes, resourceExternalId}` with only the relevant ids set | [V] `CommandProcessingResult` |
| Errors | `{developerMessage, httpStatusCode, defaultUserMessage, userMessageGlobalisationCode, errors:[{developerMessage, defaultUserMessage, userMessageGlobalisationCode, parameterName, value, args}]}`. Status codes as Fineract: **400** validation; **401** unauthenticated; **403** no permission **and** business-rule violations (invalid state, closed accounting period, limits), distinguished by `userMessageGlobalisationCode` (for example `error.msg.loan.transaction.date.cannot.be.in.closed.period` [A exact code per version]); **404** not found (cross-tenant ids too); **409** concurrency and loans locked by COB; **500** platform | [V] `ApiGlobalErrorResponse`; `PlatformDomainRuleExceptionMapper` → 403; `PlatformApiDataValidationExceptionMapper` → 400; `OptimisticLockExceptionMapper` → 409; `COBApiFilter` → 409 |
| Idempotency | `Idempotency-Key` header. A replay returns the **original status and body** with header `x-served-from-cache: true`; a duplicate arriving while the first is still executing returns **425**. Fineract-Mod additionally **requires** the key on money-moving POSTs from OAuth2 clients, derives one for Basic-auth consumers that omit it (D6 §4), and returns 409 `error.msg.idempotency.key.reused` when the same key arrives with a different body. [V] S8 `src/platform/commands`, `src/api/fineract/commands.ts`: a duplicate waits up to 5 s for the first before the 425 | [V] `CommandProperties.idemPotencyKeyHeaderName`, `IdempotentCommandExceptionMapper` (`x-served-from-cache`, 425); the stricter rules are ours |
| Dates | Requests carry `dateFormat` and `locale` with date strings in that format; responses return `[yyyy, m, d]` arrays | [V] D2.2 §3 |
| Amounts | JSON numbers at currency scale; internal arithmetic is decimal (ADR-002) | [V] D2.2 §3 |
| Enums | Fineract ids and codes (`status.id = 300`, `status.code = "loanStatusType.active"`, `accountingRule = 4`) | [V] |
| Reads | `GET /{resource}/{id}?associations=all|repaymentSchedule|transactions|charges&exclude=...`, `?template=true`, `GET /{resource}/template` | [V] |
| Pagination | Fineract style: `offset`, `limit`, `orderBy`, `sortOrder`; responses `{totalFilteredRecords, pageItems}` where Fineract paginates | [V] |
| Search | `GET /search?query=&resource=clients,loans` returning `[{entityId, entityType, entityName, entityAccountNo, entityMobileNo}]` | [V] C1 |
| Reports | `GET /runreports/{name}?R_param=...&genericResultSet=true|false&exportCSV=true` returning `{columnHeaders:[{columnName, columnType}], data:[{row:[...]}]}` | [V] R1–R3 |
| Custom fields | `/datatables` registration and `/datatables/{table}/{id}` rows, `?genericResultSet=true` | [V] |
| Composite calls | `POST /batches?enclosingTransaction=true` with `requestId`/`reference` chaining (`$.loanId`) | [V] `BatchApiResource` |
| Maker-checker | A command needing approval returns 202-style result with `commandId`; checkers use `GET /makercheckers` and `POST /makercheckers/{auditId}?command=approve|reject` | [V] `/v1/makercheckers` |
| Audit | `GET /audits?...`, `GET /audits/{id}` | [V] `/v1/audits` |
| Jobs | `GET /jobs`, `POST /jobs/{jobId}?command=executeJob`, `GET /jobs/{jobId}/runhistory` | [V] `/v1/jobs` |
| Business date | `GET/POST /businessdate` | [V] `/v1/businessdate` |
| Webhooks | `/hooks` (web template, per-event registration), `/externalevents/configuration` | [V] |
| Health | `/actuator/health` (Spring actuator path, kept so existing probes work) plus `/actuator/health/liveness|readiness` | [V] Fineract actuator |
| Tracing | `X-Request-Id` echoed; W3C `traceparent` accepted | Ours, additive |
| Rate limits | 429 with `Retry-After` per client and tenant | Ours, additive |

### Fineract resources served (pinned version; [V] resource roots from `@Path("/v1/...")` in the Fineract source)

`/authentication /users /roles /permissions /makercheckers /audits /businessdate /configurations /jobs /caches /codes /datatables /search /batches /hooks /externalevents/configuration /offices /staff /currencies /paymenttypes /holidays /workingdays /officetransactions /clients /clients/{id}/identifiers /clients/{id}/charges /clients/{id}/collaterals /clients/{id}/familymembers /{entityType}/{entityId}/documents /{entityType}/{entityId}/images /{resourceType}/{resourceId}/notes /loanproducts /loanproducts/{id}/productmix /charges /loans /loans/{id}/schedule /loans/{id}/disbursements /loans/{id}/collaterals /loans/{id}/guarantors /loans/{id}/transactions /collateral-management /loan-collateral-management /rescheduleloans /delinquency /glaccounts /journalentries /glclosures /accountingrules /financialactivityaccounts /runaccruals /provisioningcriteria /provisioningentries /provisioningcategory /savingsproducts /savingsaccounts /savingsaccounts/{id}/charges /savingsaccounts/{id}/onholdtransactions /fixeddepositproducts /fixeddepositaccounts /fixeddepositaccounts/{id}/transactions /recurringdepositproducts /recurringdepositaccounts /interestratecharts /interestratecharts/{id}/chartslabs /accounttransfers /standinginstructions /standinginstructionrunhistory /tellers /products/share /accounts/share /shareproduct/{id}/dividend /reports /runreports /creditBureauIntegration /CreditBureauConfiguration /taxes/component /taxes/group /templates /imports /notifications /sms /email`

Resources Fineract has that are **out of scope** (not served; 404): `/groups`, `/centers`, `/collectionsheet`, `/grouplevels`, `/surveys`, `/survey`, `/likelihood`, `/povertyLine`, `/adhocquery`, `/working-capital-*`, `/external-asset-owners`, `/interoperation`, `/floatingrates`, `/rates`, `/entitytoentitymapping`, `/twofactor` (replaced by the IdP), `/instance-mode`. Groups return when P9 builds them.

## 3. Extension conventions

Extensions are resources Fineract does not have. They are the only place where we design an API, and they must look like Fineract's.

1. **Path**: lower-case, concatenated plural noun under the same base: `/recoverycases`, `/payrollruns`, `/regulatoryreturns`, `/cardproducts`. Sub-resources follow the Fineract pattern `/{resource}/{id}/{subresource}`.
2. **Transitions**: `POST /{resource}/{id}?command=verb`, verbs in lowerCamel as Fineract uses (`approve`, `reject`, `activate`, `close`, `assign`, `escalate`, `submit`, `pay`, `block`, `unblock`, `hotlist`).
3. **Bodies**: `dateFormat` + `locale` + date strings; `paymentTypeId`; `externalId`; amounts as numbers. Field names are lowerCamel. Enumerations are returned as `{id, code, value}` objects like Fineract's.
4. **Results**: the `CommandProcessingResult` envelope with `resourceId` and, where useful, `changes`.
5. **Templates**: `GET /{resource}/template` returns dropdown options, as Fineract does.
6. **Reads**: `GET /{resource}` with Fineract pagination parameters; `GET /{resource}/{id}`; filter query parameters are explicit and documented (never a raw `where`).
7. **Machine callbacks** (provider webhooks, processor authorisations) live under `/internal/{provider}/...` with mTLS or IP allow-listing, mirroring Fineract's `/internal/*` convention.
8. **Reports and worklists** are `/runreports/{name}`, not bespoke resources, unless they are actionable (a worklist whose rows are acted on through commands may be a resource).
9. **Marking**: in specs and OpenAPI, every extension carries the tag `[Extension]`; the generated OpenAPI groups them under `x-fineract-mod-extension: true`.
10. **Review**: a new top-level extension resource needs an architect review against this list before implementation.

## 4. Differences from Apache Fineract (all additive or stricter)

| Area | Fineract | Fineract-Mod | Why |
|---|---|---|---|
| Idempotency | Optional header; replay with `x-served-from-cache` | Same replay behaviour; required for OAuth2 clients on money-moving POSTs; derived key for Basic-auth consumers; 409 on key reuse with a different body | DF-02 |
| Duplicate `externalId` on a transaction | Rejected or allowed depending on version [A] | Always rejected: 403 `error.msg.loan.transaction.externalId.duplicate` [A exact code] in Fineract's error shape | Exactly-once |
| `editDisbursements` malformed body | Accepted and ignored | 400 | DF-08 |
| Repayment on a written-off loan | Rejected | Routed to recovery with a flag | DF-04 |
| Unknown fields | Ignored | Ignored and logged; counted per consumer | Observability |
| Error message text | Fineract's | May differ; codes and structure identical | veend-tenant only logs them [V] |
| Additional response fields | — | Optional extras (for example `commandLogId`, `requestId`) | Never removed or renamed |
| Health | `/actuator/health` | Same, plus liveness/readiness | — |
| OAuth2 token endpoint | External authorization server | `POST /fineract-provider/oauth2/token` (client credentials, 10-minute JWT); errors in OAuth2's shape | BR-PLT-07 |
| Rate limiting, request ids | — | Added: 429 `error.msg.rate.limit.exceeded` and 413 `error.msg.request.body.too.large` (10 MiB) in Fineract's error shape; `X-Request-Id` echoed | Operations |
| Statement timeout | Depends on the database and driver [A] | 503 `error.msg.platform.service.unavailable` (retryable), like Fineract's `serviceUnavailable` | processing §1 R5 |

Every difference is also listed in [D6 §4](../07-migration-strategy.md#4-api-compatibility-considerations) and covered by a contract test.

## 5. Example: repayment (Fineract-shaped)

```http
POST /fineract-provider/api/v1/loans/48211/transactions?command=repayment
Authorization: Basic <...>          (or: Bearer <token>)
Fineract-Platform-TenantId: lenderA
Idempotency-Key: remita:48211:2026-10-28:REM-889912
Content-Type: application/json

{ "dateFormat": "dd MMMM yyyy", "locale": "en", "transactionDate": "28 October 2026",
  "transactionAmount": 15500, "paymentTypeId": 3, "externalId": "REM-889912",
  "note": "Payroll deduction Oct-2026" }
```
```http
200 OK
{ "officeId": 1, "clientId": 902, "loanId": 48211, "resourceId": 990122,
  "changes": { "transactionDate": "28 October 2026", "transactionAmount": "15500", "locale": "en", "dateFormat": "dd MMMM yyyy", "paymentTypeId": 3, "note": "Payroll deduction Oct-2026" },
  "resourceExternalId": "REM-889912" }
```

A subsequent `GET /loans/48211?associations=transactions` returns the transaction with `type: {id: 2, code: "loanTransactionType.repayment", repayment: true}`, `date: [2026,10,28]`, `amount: 15500`, and the `principalPortion`, `interestPortion`, `feeChargesPortion`, `penaltyChargesPortion` split.

## 6. Contract and testing

1. **Pinned contract**: P-D D12 commits the Fineract OpenAPI document for the version LendLot runs to `docs/api/fineract-openapi-<version>.yaml` (the only non-Markdown artefact of this phase, produced in P0, not now). Until then `docs/api/fineract-mod-openapi.json` (S5, provisional) records what we serve and the shared shapes, checked against the code by `test/api/fineract/openapi.test.ts`.
2. **Recorded-traffic suite**: scrubbed `APICalls` samples from veend-tenant and Giro replayed against Fineract-Mod; the consumed fields (D2.2 §3, D2.7 §4) must match exactly. This is gate G5.
3. **Oracle suite**: for each scenario in the golden harness (ADR-009), the same request sequence is sent to Fineract and Fineract-Mod and the responses are diffed field by field, ignoring only the documented differences in §4.
4. **Schema suite**: our generated OpenAPI is validated against the pinned Fineract document for every path we claim to serve (no missing required fields, no type changes).
5. **Extension suite**: every `[Extension]` resource has a route test for the naming checklist (§3) and a permission test.
