-- Permission codes for the Clients module (05-modules/clients.md §10, P1), named as Fineract names them.
-- CREATE/UPDATE/DELETE_CLIENT came with the IAM baseline (0002). Each maker-checkable action gets its
-- *_CHECKER code. READ_CLIENT_PII lets a caller see a client's BVN and NIN in clear: ALL_FUNCTIONS_READ
-- does not include it (src/kernel/clients/pii-access.ts).
-- A BVN or NIN change needs a checker by default (FR-CLI-04); a tenant can switch that off with PUT /permissions.

-- migrate:up
WITH entity (entity, actions) AS (
  VALUES
    ('CLIENT',           ARRAY['ACTIVATE', 'CLOSE', 'REJECT', 'WITHDRAW', 'REACTIVATE', 'UNDOREJECT', 'UNDOWITHDRAWAL',
                               'ASSIGNSTAFF', 'UNASSIGNSTAFF']),
    ('CLIENTIDENTIFIER', ARRAY['UPDATE'])
),
maker AS (
  SELECT e.entity, a AS action FROM entity e, unnest(e.actions) AS a
)
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
SELECT action || '_' || entity, 'portfolio', entity, action, true FROM maker
UNION ALL
SELECT action || '_' || entity || '_CHECKER', 'portfolio', entity, action || '_CHECKER', false FROM maker
UNION ALL
VALUES ('READ_CLIENTIDENTIFIER', 'portfolio', 'CLIENTIDENTIFIER', 'READ', false),
       ('READ_CLIENT_PII', 'portfolio', 'CLIENT', 'READ_PII', false);

INSERT INTO maker_checker_config (permission_code, enabled) VALUES ('UPDATE_CLIENTIDENTIFIER', true);

-- migrate:down
DELETE FROM maker_checker_config WHERE permission_code LIKE '%CLIENTIDENTIFIER%';
DELETE FROM permission
 WHERE (entity = 'CLIENT' AND action IN ('ACTIVATE', 'CLOSE', 'REJECT', 'WITHDRAW', 'REACTIVATE', 'UNDOREJECT', 'UNDOWITHDRAWAL',
                                        'ASSIGNSTAFF', 'UNASSIGNSTAFF', 'ACTIVATE_CHECKER', 'CLOSE_CHECKER', 'REJECT_CHECKER',
                                        'WITHDRAW_CHECKER', 'REACTIVATE_CHECKER', 'UNDOREJECT_CHECKER', 'UNDOWITHDRAWAL_CHECKER',
                                        'ASSIGNSTAFF_CHECKER', 'UNASSIGNSTAFF_CHECKER', 'READ_PII'))
    OR entity = 'CLIENTIDENTIFIER';
