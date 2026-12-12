-- Provisioning (05-modules/writeoff-provisioning.md FR-WO-05/06): Fineract's command codes for categories
-- (PROVISIONCATEGORY), criteria (PROVISIONCRITERIA), runs (CREATE_ and RECREATE_PROVISIONENTRIES) and
-- posting a run's journal entries (CREATE_PROVISIONJOURNALENTRIES), each with its *_CHECKER code. Posting
-- always waits for a checker (FR-WO-06), whatever its maker-checker setting.
--
-- Fineract reads all three resources for any signed-in user; reading here needs READ_PROVISIONCATEGORY,
-- READ_PROVISIONCRITERIA or READ_PROVISIONENTRIES [A version], which ALL_FUNCTIONS_READ covers. No
-- baseline role is granted the write codes: veend-tenant does no provisioning; finance staff are granted
-- them through /roles.

-- migrate:up
WITH entity (entity, actions) AS (
  VALUES ('PROVISIONCATEGORY', ARRAY['CREATE', 'UPDATE', 'DELETE']),
         ('PROVISIONCRITERIA', ARRAY['CREATE', 'UPDATE', 'DELETE']),
         ('PROVISIONENTRIES', ARRAY['CREATE', 'RECREATE']),
         ('PROVISIONJOURNALENTRIES', ARRAY['CREATE'])
),
maker AS (SELECT e.entity, a AS action FROM entity e, unnest(e.actions) AS a)
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
SELECT 'READ_' || entity, 'accounting', entity, 'READ', false FROM entity WHERE entity <> 'PROVISIONJOURNALENTRIES'
UNION ALL
SELECT action || '_' || entity, 'accounting', entity, action, true FROM maker
UNION ALL
SELECT action || '_' || entity || '_CHECKER', 'accounting', entity, action || '_CHECKER', false FROM maker;

-- migrate:down
DELETE FROM role_permission WHERE permission_code IN (SELECT code FROM permission WHERE entity IN ('PROVISIONCATEGORY', 'PROVISIONCRITERIA', 'PROVISIONENTRIES', 'PROVISIONJOURNALENTRIES'));
DELETE FROM permission WHERE entity IN ('PROVISIONCATEGORY', 'PROVISIONCRITERIA', 'PROVISIONENTRIES', 'PROVISIONJOURNALENTRIES');
