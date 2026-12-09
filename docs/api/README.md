# API contract files

| File | What it is | Status |
|---|---|---|
| `fineract-mod-openapi.json` | What Fineract-Mod serves so far, and the shared shapes every route uses: `ApiGlobalErrorResponse`, `ApiParameterError`, `CommandProcessingResult`, `[yyyy, m, d]` dates, enum options, actuator probes | **Provisional** (S5, 2026-12-09) |
| `fineract-openapi-<version>.yaml` | The Apache Fineract OpenAPI document for the version LendLot runs: the contract ([ADR-012](../blueprint/04-target-architecture/adr/ADR-012-fineract-api-as-is.md)) | Not yet committed: discovery task D12 pins the version |

Until D12 closes, shapes and codes follow current Apache Fineract (`develop`, read 2026-12-09) and every path is `[A version]`. Message text may differ from Fineract; status codes, codes (`userMessageGlobalisationCode`) and structure may not ([api-design §4](../blueprint/04-target-architecture/api-design.md#4-differences-from-apache-fineract-all-additive-or-stricter)).

`test/api/fineract/openapi.test.ts` keeps `fineract-mod-openapi.json` in step with the code: its schemas must list exactly the fields the code produces, and every path the router serves must be documented. From the slices that add resources, the document is generated from the route schemas and validated against the pinned Fineract document (api-design §6, schema suite).

Open `[A]` items in the shapes:
- Whether Fineract sends `"errors": null` or leaves the key out when an error has no parameter detail (we leave it out).
- The `{ "value": ... }` shape of `args` entries (`ApiErrorMessageArg`).
- Whether Fineract requires `locale` for decimals sent as JSON numbers (we do not).
- Spring's `application/vnd.spring-boot.actuator.v3+json` content type on actuator responses (we send `application/json`).
