-- The reason a loan was written off (05-modules/writeoff-provisioning.md FR-WO-01, §5; Fineract's
-- `writeoffReasonId`), kept for the write-off register (FR-WO-07). Set by WRITEOFF_LOAN, cleared by
-- UNDOWRITEOFF_LOAN. The id names a code value; it is stored but not checked until the codes module lands,
-- like the clients' closure and rejection reasons.
--
-- [A version] Whether the pinned Fineract release accepts `writeoffReasonId` on `?command=writeoff`.

-- migrate:up
ALTER TABLE loan ADD COLUMN writeoff_reason_id BIGINT CHECK (writeoff_reason_id > 0);

-- migrate:down
ALTER TABLE loan DROP COLUMN writeoff_reason_id;
