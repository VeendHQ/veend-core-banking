-- Integrity hold (05-modules/cob-jobs.md BR-COB-07): close of business checks each loan's balances against
-- its instalments and its journal lines; a loan whose records disagree is held. A held loan takes no
-- commands but reads, and close of business skips it, until a checker releases the hold.
-- `integrity_issues`: what disagreed, as the check found it ([{check, expected, actual}]).

-- migrate:up
ALTER TABLE loan
  ADD COLUMN integrity_hold BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN integrity_hold_on DATE,
  ADD COLUMN integrity_issues JSONB,
  ADD CONSTRAINT loan_integrity_hold_on CHECK (integrity_hold = (integrity_hold_on IS NOT NULL));
CREATE INDEX loan_integrity_held ON loan (id) WHERE integrity_hold;

-- migrate:down
DROP INDEX loan_integrity_held;
ALTER TABLE loan DROP CONSTRAINT loan_integrity_hold_on, DROP COLUMN integrity_issues, DROP COLUMN integrity_hold_on, DROP COLUMN integrity_hold;
