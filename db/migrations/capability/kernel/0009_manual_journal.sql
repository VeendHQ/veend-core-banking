-- Manual journal entries (05-modules/accounting.md FR-ACC-04, FR-ACC-05; Fineract `POST /journalentries`).
--
-- A manual entry's lines may each carry their own comment, as Fineract's `credits[]` / `debits[]` items
-- do; reads show a line's comment, else its entry's.

-- migrate:up
ALTER TABLE journal_line ADD COLUMN comments TEXT CHECK (length(comments) <= 500);

-- migrate:down
ALTER TABLE journal_line DROP COLUMN comments;
