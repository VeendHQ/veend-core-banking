-- Delinquency ranges, buckets and loan delinquency tags (05-modules/cob-jobs.md §10; Fineract's
-- DELINQUENCY_BUCKET, DELINQUENCY_RANGE and DELINQUENCY_TAGS permissions). Tenant administrators manage
-- ranges and buckets; reading is covered by ALL_FUNCTIONS_READ.
--
-- [A version] Fineract checks the DELINQUENCY_BUCKET permission for range commands too; here each range
-- command needs its own DELINQUENCY_RANGE permission.

-- migrate:up
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker) VALUES
  ('READ_DELINQUENCY_BUCKET', 'portfolio', 'DELINQUENCY_BUCKET', 'READ', false),
  ('CREATE_DELINQUENCY_BUCKET', 'portfolio', 'DELINQUENCY_BUCKET', 'CREATE', true),
  ('UPDATE_DELINQUENCY_BUCKET', 'portfolio', 'DELINQUENCY_BUCKET', 'UPDATE', true),
  ('DELETE_DELINQUENCY_BUCKET', 'portfolio', 'DELINQUENCY_BUCKET', 'DELETE', true),
  ('CREATE_DELINQUENCY_RANGE', 'portfolio', 'DELINQUENCY_RANGE', 'CREATE', true),
  ('UPDATE_DELINQUENCY_RANGE', 'portfolio', 'DELINQUENCY_RANGE', 'UPDATE', true),
  ('DELETE_DELINQUENCY_RANGE', 'portfolio', 'DELINQUENCY_RANGE', 'DELETE', true),
  ('READ_DELINQUENCY_TAGS', 'portfolio', 'DELINQUENCY_TAGS', 'READ', false);
INSERT INTO role_permission (role_id, permission_code)
  SELECT r.id, p.code FROM role r CROSS JOIN (VALUES
    ('CREATE_DELINQUENCY_BUCKET'), ('UPDATE_DELINQUENCY_BUCKET'), ('DELETE_DELINQUENCY_BUCKET'),
    ('CREATE_DELINQUENCY_RANGE'), ('UPDATE_DELINQUENCY_RANGE'), ('DELETE_DELINQUENCY_RANGE')) AS p (code)
   WHERE r.name = 'TENANT_ADMIN'
  ON CONFLICT DO NOTHING;

-- migrate:down
DELETE FROM role_permission WHERE permission_code LIKE '%DELINQUENCY%';
DELETE FROM permission WHERE code LIKE '%DELINQUENCY%';
