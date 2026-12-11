-- COB report snapshot (05-modules/cob-jobs.md FR-COB-04; reporting.md §5, FR-RPT-03/04, BR-RPT-02).
--
-- One row per active loan (status 300) per COB date, written by the lending tenant step REPORT_SNAPSHOTS
-- at the end of each successful run. Both compat reports read it: `Aging Detail` (the rows in arrears)
-- and `ActiveLoansSummary` (rows grouped by office and currency, with its filters).
--
-- reporting.md §5 sketches two tables (rpt_aging_detail, and rpt_active_loans_summary aggregated by
-- office). One per-loan table serves both: the summary's filters (product, and later officer, fund and
-- purpose) and its distinct-client count cannot be answered from rows already summed per office.
--
-- Figures follow the loan's `summary` in GET /loans (fees include those collected at disbursement);
-- overdue amounts and the overdue-since date come from the arrears step of the same run.
-- Names, numbers and the office's place in the hierarchy are copied, so a report for a past COB date
-- reads as it did that night.

-- migrate:up
CREATE TABLE rpt_loan_snapshot (
  cob_date              DATE          NOT NULL,
  loan_id               BIGINT        NOT NULL,
  loan_account_no       TEXT          NOT NULL,
  product_id            BIGINT        NOT NULL,
  currency_code         CHAR(3)       NOT NULL,
  office_id             BIGINT        NOT NULL,
  office_hierarchy      TEXT          NOT NULL,
  office_name           TEXT          NOT NULL,
  client_id             BIGINT        NOT NULL,
  client_account_no     TEXT          NOT NULL,
  client_name           TEXT          NOT NULL,
  loan_amount           NUMERIC(19,6) NOT NULL,
  principal_disbursed   NUMERIC(19,6) NOT NULL,
  principal_repaid      NUMERIC(19,6) NOT NULL,
  principal_outstanding NUMERIC(19,6) NOT NULL,
  principal_overdue     NUMERIC(19,6) NOT NULL,
  interest_charged      NUMERIC(19,6) NOT NULL,
  interest_repaid       NUMERIC(19,6) NOT NULL,
  interest_outstanding  NUMERIC(19,6) NOT NULL,
  interest_overdue      NUMERIC(19,6) NOT NULL,
  fee_charged           NUMERIC(19,6) NOT NULL,
  fee_repaid            NUMERIC(19,6) NOT NULL,
  fee_outstanding       NUMERIC(19,6) NOT NULL,
  fee_overdue           NUMERIC(19,6) NOT NULL,
  penalty_charged       NUMERIC(19,6) NOT NULL,
  penalty_repaid        NUMERIC(19,6) NOT NULL,
  penalty_outstanding   NUMERIC(19,6) NOT NULL,
  penalty_overdue       NUMERIC(19,6) NOT NULL,
  -- Days from the oldest overdue instalment to the business date after the COB date (Fineract's report
  -- counts to CURDATE()); 0 when nothing is overdue.
  days_in_arrears       INTEGER       NOT NULL CHECK (days_in_arrears >= 0),
  overdue_since         DATE,
  delinquency_range_id  BIGINT,
  npa                   BOOLEAN       NOT NULL,
  PRIMARY KEY (cob_date, loan_id),
  CHECK ((days_in_arrears = 0) = (overdue_since IS NULL))
);
CREATE INDEX rpt_loan_snapshot_by_office ON rpt_loan_snapshot (cob_date, office_hierarchy);

-- migrate:down
DROP TABLE rpt_loan_snapshot;
