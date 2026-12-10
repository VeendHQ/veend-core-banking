-- Permission codes for datatable definitions (05-modules/extensibility-datatables.md §10, P1), named as
-- Fineract names them. The spec's UPDATE_ATTRIBUTESCHEMA is spelt CREATE/UPDATE/DELETE/REGISTER/
-- DEREGISTER_DATATABLE, Fineract's codes for the same thing. Values themselves need the entity's
-- permission (UPDATE_CLIENT for a client's datatables, READ_CLIENT to read them), not per-datatable codes.

-- migrate:up
WITH entity (entity, actions) AS (
  VALUES ('DATATABLE', ARRAY['CREATE', 'UPDATE', 'DELETE', 'REGISTER', 'DEREGISTER'])
),
maker AS (
  SELECT e.entity, a AS action FROM entity e, unnest(e.actions) AS a
)
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
SELECT 'READ_' || entity, 'configuration', entity, 'READ', false FROM entity
UNION ALL
SELECT action || '_' || entity, 'configuration', entity, action, true FROM maker
UNION ALL
SELECT action || '_' || entity || '_CHECKER', 'configuration', entity, action || '_CHECKER', false FROM maker;

-- migrate:down
DELETE FROM maker_checker_config WHERE permission_code LIKE '%DATATABLE%';
DELETE FROM permission WHERE entity = 'DATATABLE';
