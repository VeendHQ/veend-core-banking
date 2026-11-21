# Hand-off: Compliance, Risk and Regulatory Reporting

> **Audience:** the compliance officer, the risk function and whoever prepares CBN, NDIC, NFIU and credit-bureau submissions. **Your role:** you own the classification basis, the regulatory mappings, return approval and bureau submissions.

## 1. The problem this design fixes

Pettysave's CBN MMFBR 761 for 30-Sep-2026 reports Lost loans of ₦5.5m, while its own PAR report for the same date shows ₦103.9m. Under the same provisioning rates that is a potential ~₦100m provision shortfall ([input review §2.2](../09-input-reviews/recovery-team-2026-10.md), risk R-REG-01). It happens when classification has more than one owner.

In Fineract-Mod, **one classification engine** produces the DPD, bucket and provision basis for every loan and overdraft. PAR, provisioning, CBN 761/771 and bureau files all read the **same month-end snapshot**, and the exposure basis is printed on every output (BR-WO-04a, BR-REG-09). Two reports can no longer disagree silently.

**This is separate from Fineract-Mod:** Pettysave should resolve the existing discrepancy with its finance team and the regulator now. Fineract-Mod will recompute from loan-level data at migration and must match the corrected figures.

## 2. Decisions we need from you

| # | Decision | Default proposed | Due | Reference |
|---|---|---|---|---|
| C-1 | Classification basis and buckets: CBN prudential (Performing 0; Pass & Watch 1–30; Substandard 31–60; Doubtful 61–90; Lost ≥ 91 DPD) | As stated (RT-01) | Before G4 | [writeoff-provisioning](../05-modules/writeoff-provisioning.md) |
| C-2 | Exposure basis for provisioning: outstanding principal, total outstanding, or past due only | Outstanding principal | Before G4 | BR-WO-04a |
| C-3 | Which basis is correct for Pettysave's 761 today | — | Before D10 closes | Input review §8 |
| C-4 | IFRS 9 staging and ECL model approach (with finance) | Stage 1: 0–30, 2: 31–90, 3: > 90 DPD | Before P7-G | RT-01, FR-WO-09/10 |
| C-5 | Restructured-loan cure period before upgrade | N on-time instalments [A] | Before P7-R | BR-RS-03 |
| C-6 | Owner of regulatory line mappings (MMFBR line codes → GL, buckets, maturity bands) | Compliance, with finance as checker | Before P7-G | BR-REG-06 |
| C-7 | Current CBN submission format and portal, NDIC format, NFIU goAML access | — | Before P7-G | [regulatory-reporting §14](../05-modules/regulatory-reporting.md) |
| C-8 | Bureau contracts and file formats (CRC, FirstCentral, CreditRegistry); consent rules | — | Before P7-G | BR-REG-04 |
| C-9 | CTR thresholds and STR workflow | ₦5m individual, ₦10m corporate [A] | Before P7-G | BR-REG-11 |
| C-10 | KYC tiers and limits in force | CBN tiered KYC | Before P6-A | [savings-current-accounts](../05-modules/savings-current-accounts.md) |
| C-11 | Debt-recovery contact rules (hours, frequency) | CBN consumer-protection guidance | Before P7-R | BR-RCV-03 |
| C-12 | Regulator notification for the BankOne → Fineract-Mod change | — | Before G8-B | [D6 §13.4](../07-migration-strategy.md#134-cut-over) |

## 3. How returns are produced

1. Month-end COB runs and finance closes the period. Returns are generated **only from a closed month** (BR-REG-01).
2. You start a return run for a reporting date. The system maps lines from the Insight snapshot using the mapping version in force.
3. Validations run before export: MMFBR 300 balances; 300 loan lines = 761 total = loan sub-ledger; 761 buckets = classification output on the printed basis; provisions in 300 = provisioning entry; 1000 P&L ties to the GL; loan counts consistent across 711, 763 and 771 (FR-REG-03).
4. A failing validation blocks export unless you override it with a reason, which is stored on the run (BR-REG-05).
5. A checker in compliance approves. The file hash is immutable; a correction is a new run with a diff (BR-REG-08).
6. You record the portal reference after submission.

Bureau files follow the same pattern: generate, validate, approve, submit, ingest the bureau's error report, resubmit.

## 4. Roles

`COMPLIANCE_OFFICER` (maker for runs, mappings and overrides) and a second compliance user as checker. AML alerts (CTR/STR) are visible only to compliance roles (BR-REG-11).

## 5. What you sign off

| Gate | You sign |
|---|---|
| G4 | Classification buckets, basis and provisioning criteria (with finance) |
| G5 | Core CBN returns (300, 1000, 761, 771, 763) tie to the TB in UAT |
| G7-G | Pettysave's 30-Sep-2026 return set regenerated from migrated data, every line reconciled or explained; bureau files accepted; ECL model approved |
| G8-B | Returns for the cut-over month |

## 6. Acceptance test you should insist on

Regenerate Pettysave's 30-Sep-2026 MMFBR set from migrated data and compare line by line with what was submitted. Every difference must be explained, including the 761 discrepancy.
