-- Permission codes for the Organisation module (05-modules/organisation.md §10, P1). OFFICE, STAFF and
-- PAYMENTTYPE came with the IAM baseline (0002); these are the rest, named as Fineract names them.
-- Each maker-checkable action gets its *_CHECKER code, as in 0002.

-- migrate:up
WITH entity (entity, actions) AS (
  VALUES
    ('CURRENCY',    ARRAY['UPDATE']),
    ('HOLIDAY',     ARRAY['CREATE', 'UPDATE', 'DELETE', 'ACTIVATE']),
    ('WORKINGDAYS', ARRAY['UPDATE'])
),
maker AS (
  SELECT e.entity, a AS action FROM entity e, unnest(e.actions) AS a
)
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
SELECT 'READ_' || entity, 'organisation', entity, 'READ', false FROM entity
UNION ALL
SELECT action || '_' || entity, 'organisation', entity, action, true FROM maker
UNION ALL
SELECT action || '_' || entity || '_CHECKER', 'organisation', entity, action || '_CHECKER', false FROM maker;

-- migrate:down
DELETE FROM permission WHERE entity IN ('CURRENCY', 'HOLIDAY', 'WORKINGDAYS');
