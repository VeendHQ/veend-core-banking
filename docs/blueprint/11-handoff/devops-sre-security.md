# Hand-off: DevOps, SRE and Security

> **Audience:** the DevOps engineer, SRE on-call, and the security lead. **Your role:** you build and run the platform, own availability, backups and DR, and own the security baseline and pen test.

## 1. What you are running

| Process | Profile | Role | Scaling |
|---|---|---|---|
| `api` | all | Fineract REST API as-is plus extensions | Horizontal, stateless |
| `worker` | all | Outbox dispatch, webhooks, COB partitions, reports | Horizontal |
| `clock` | all | Single active scheduler (Postgres advisory-lock leader) | Active/standby |
| `channel-api` | `bank` | 24×7 inbound rails (NIP credits, card authorisations); never waits on COB locks (queues into `pending_credit`) | Horizontal, own SLO |
| `report-worker` | `bank` | Long reports and returns on the read replica | Horizontal |

Deployment profiles `lender`, `treasury` and `bank` select capabilities and processes. **Bank tenants run on their own cluster** ([ADR-011](../04-target-architecture/adr/ADR-011-layered-capabilities-account-kernel.md)). Data: PostgreSQL 16 (primary, replica, WAL archive), Redis with persistence. One container image; process type chosen at start.

Full detail: [operations](../04-target-architecture/operations.md), [security and tenancy](../04-target-architecture/security-tenancy.md).

## 2. Targets you own

| Target | Value |
|---|---|
| API availability | 99.9% |
| Repayment command p95 | < 300 ms |
| COB | All tenants < 30 min for 1M active loans; may lag up to 6 h without data loss |
| RPO / RTO | ≤ 5 min / ≤ 1 h |
| Restore drill | Quarterly, including a single-tenant restore |
| Security | OWASP ASVS L2; pen test with no open high or critical findings before the first cut-over (G-SEC) |

## 3. Work packages by gate

| Gate | Deliverable |
|---|---|
| G0 | CI/CD (lint, types, unit, property, golden replay, integration with Testcontainers, contract, schema suite, SBOM, image scan); dev and staging; secret manager with boot-time validation; logs with redaction; metrics and traces; per-capability DB roles; deployment profiles build |
| G1–G4 | Migration runner as a pre-deploy job (platform, then tenants, bounded parallel); expand-migrate-contract policy; read replica; alerting (§4) |
| G5 | Production environment; WAL archiving and PITR; first restore drill; runbooks; pen test and fixes; on-call rota |
| G6 | Shadow proxy per tenant; cut-over automation; 30-day hypercare dashboards |
| G6-A..C | `bank` profile cluster; `channel-api` with mTLS/IP allow-lists for `/internal/*`; HSM or KMS integration for NIBSS keys [A] |
| G7-K | PCI scope review: no PAN, PIN or CVV anywhere; processor-hosted card data; external QSA |

## 4. Alerts (initial)

Unbalanced ledger (P1) · COB not complete by 06:00 tenant time (P1) · audit chain broken (P1) · migration reconciliation diff (P1) · outbox lag > 5 min (P2) · webhook dead letters (P2) · 5xx > 1% for 5 min (P2). For bank tenants add: `pending_credit` queue age > 60 s (P1) and NIBSS adapter error rate (P1).

## 5. Security baseline (G0)

TLS 1.2+ everywhere; no default credentials; boot fails on a missing secret; log redaction of authorization headers, passwords, BVN, NIN and account numbers; BVN/NIN column encryption with KMS-wrapped keys; Basic auth only for allow-listed clients and IPs, with argon2 hashes and rate limits; OAuth2/OIDC with MFA for checker, finance and admin roles; Bull Board and MCP disabled in production; dependency scanning and SBOM per build; cross-tenant isolation test suite in CI.

## 6. What we need from you

| # | Item | Due |
|---|---|---|
| D-1 | Cloud account, cluster and secret manager | Week 1 |
| D-2 | IdP choice for OIDC | Before G0 |
| D-3 | Volume figures from D4 to size environments | G-D |
| D-4 | Pen-test vendor booked | Before G5 |
| D-5 | Separate bank cluster plan and network design for NIBSS and processor links | Before P6-C (deferred decisions D11 permitting) |
