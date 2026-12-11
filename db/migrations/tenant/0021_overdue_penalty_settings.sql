-- Overdue penalties (05-modules/charges.md BR-CHG-05, cob-jobs.md BR-COB-06): Fineract's three settings
-- for its "apply charge to overdue loans" COB step, with Fineract's names and defaults.
--
-- - penalty-wait-period: an instalment draws its overdue penalty once it is this many days past due (on
--   COB date >= due date + value). Disabled counts as 0.
-- - grace-on-penalty-posting: the penalty is dated this many days after the instalment's due date (so it
--   falls in that instalment's period when 0). Disabled counts as 0.
-- - backdate-penalties-enabled: on, a penalty not yet applied to an instalment overdue for longer than the
--   wait is applied late (catching up); off, only instalments exactly `penalty-wait-period` days past due
--   draw one. On or off; takes no value.

-- migrate:up
INSERT INTO configuration (id, name, enabled, value, description) VALUES
  (4, 'penalty-wait-period', true, 2,
   'Days an instalment must be past due before close of business applies the product''s overdue penalty. Disabled: 0.'),
  (5, 'grace-on-penalty-posting', true, 0,
   'Days after the instalment''s due date the overdue penalty is dated (it falls in the instalment period that holds that date). Disabled: 0.'),
  (6, 'backdate-penalties-enabled', true, NULL,
   'Overdue penalties missed on earlier dates (a loan overdue for longer than the wait) are applied late. Off: only instalments exactly penalty-wait-period days past due draw one. On or off; takes no value.');

-- migrate:down
DELETE FROM configuration WHERE name IN ('penalty-wait-period', 'grace-on-penalty-posting', 'backdate-penalties-enabled');
