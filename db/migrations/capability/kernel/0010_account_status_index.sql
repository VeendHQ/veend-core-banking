-- COB populations (05-modules/cob-jobs.md FR-COB-02): the accounts of a kind in given statuses, by id.
-- `listAccountIds` in the account contract (kernel API 1.1.0) reads through this index.

-- migrate:up
CREATE INDEX financial_account_kind_status ON financial_account (kind, status, id);

-- migrate:down
DROP INDEX financial_account_kind_status;
