-- Scheduler jobs (05-modules/cob-jobs.md §6: GET /jobs, POST /jobs/{jobId}?command=executeJob) and the two
-- compat reports served from the COB snapshot (reporting.md FR-RPT-03/04).
--
-- READ_SCHEDULER and EXECUTEJOB_SCHEDULER are Fineract's codes. Fineract names report permissions after
-- the report (`READ_Aging Detail`); permission codes here are upper-case identifiers, so the report codes
-- are READ_AGINGDETAIL and READ_ACTIVELOANSSUMMARY [A version]. ALL_FUNCTIONS_READ covers the READ_ codes,
-- so the SERVICE_LENDING role (veend-tenant) already has them. TENANT_ADMIN may run jobs.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('READ_SCHEDULER', 'jobs', 'SCHEDULER', 'READ', false),
  ('EXECUTEJOB_SCHEDULER', 'jobs', 'SCHEDULER', 'EXECUTEJOB', false),
  ('READ_AGINGDETAIL', 'report', 'AGINGDETAIL', 'READ', false),
  ('READ_ACTIVELOANSSUMMARY', 'report', 'ACTIVELOANSSUMMARY', 'READ', false);
INSERT INTO role_permission (role_id, permission_code)
  SELECT r.id, 'EXECUTEJOB_SCHEDULER' FROM role r WHERE r.name = 'TENANT_ADMIN'
  ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permission WHERE permission_code IN ('READ_SCHEDULER', 'EXECUTEJOB_SCHEDULER', 'READ_AGINGDETAIL', 'READ_ACTIVELOANSSUMMARY');
DELETE FROM permission WHERE code IN ('READ_SCHEDULER', 'EXECUTEJOB_SCHEDULER', 'READ_AGINGDETAIL', 'READ_ACTIVELOANSSUMMARY');
