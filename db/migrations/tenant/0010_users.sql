-- Users and the rest of Fineract's role commands (platform-core §5, §6; P1 /users, /roles).
--
-- - app_user is the built-in user store: Fineract's m_appuser. Users hold roles through principal_role
--   ('USER', id::text). Their office and staff live in the kernel schema, so office_id and staff_id carry
--   no foreign key (the tenant role cannot see the kernel schema); the user commands check them through
--   the kernel (src/platform/iam/organisation-directory.ts). Offices and staff are never deleted.
-- - Sign-in for users waits for the IdP decision (platform-core §14): password_hash, idp_subject,
--   mfa_secret_enc and failed_logins are here so migrated Fineract users keep their place, but nothing
--   authenticates against them yet.
-- - Deleting a user is a soft delete, as in Fineract: the row stays for the audit trail and its username
--   is free again. The tenant role may not delete rows.
-- - Role codes Fineract has that S7 did not seed: PERMISSIONS_ROLE (PUT /roles/{id}/permissions),
--   ENABLE_ROLE and DISABLE_ROLE.
-- [A version] codes per the Fineract version pinned by D12.

-- migrate:up
CREATE TABLE app_user (
  id                     BIGSERIAL   PRIMARY KEY,
  username               TEXT        NOT NULL CHECK (username ~ '^\S{1,100}$'),
  firstname              TEXT        NOT NULL CHECK (length(btrim(firstname)) BETWEEN 1 AND 100),
  lastname               TEXT        NOT NULL CHECK (length(btrim(lastname)) BETWEEN 1 AND 100),
  email                  TEXT        CHECK (length(email) <= 100),
  office_id              BIGINT      NOT NULL CHECK (office_id > 0),
  staff_id               BIGINT      CHECK (staff_id > 0),
  password_hash          TEXT        CHECK (password_hash ~ '^\$argon2id\$'),
  password_never_expires BOOLEAN     NOT NULL DEFAULT false,
  password_updated_at    TIMESTAMPTZ,
  idp_subject            TEXT        UNIQUE,
  mfa_secret_enc         BYTEA,
  failed_logins          INTEGER     NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  status                 TEXT        NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DELETED')),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at             TIMESTAMPTZ,
  CHECK ((status = 'DELETED') = (deleted_at IS NOT NULL)),
  CHECK ((password_hash IS NULL) = (password_updated_at IS NULL))
);
-- Usernames are unique among users that are not deleted, ignoring case.
CREATE UNIQUE INDEX app_user_username_unique ON app_user (lower(username)) WHERE status <> 'DELETED';
CREATE INDEX app_user_office_idx ON app_user (office_id);

WITH entity (entity, actions) AS (
  VALUES ('ROLE', ARRAY['PERMISSIONS', 'ENABLE', 'DISABLE'])
),
maker AS (
  SELECT e.entity, a AS action FROM entity e, unnest(e.actions) AS a
)
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
SELECT action || '_' || entity, 'authorisation', entity, action, true FROM maker
UNION ALL
SELECT action || '_' || entity || '_CHECKER', 'authorisation', entity, action || '_CHECKER', false FROM maker;

-- Role descriptions: Fineract caps them at 500 characters.
ALTER TABLE role ADD CONSTRAINT role_description_length CHECK (description IS NULL OR length(description) <= 500);

DO $$ BEGIN
  EXECUTE format('REVOKE DELETE, TRUNCATE ON app_user FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;

-- migrate:down
ALTER TABLE role DROP CONSTRAINT role_description_length;
DELETE FROM maker_checker_config WHERE permission_code IN ('PERMISSIONS_ROLE', 'ENABLE_ROLE', 'DISABLE_ROLE');
DELETE FROM role_permission WHERE permission_code ~ '^(PERMISSIONS|ENABLE|DISABLE)_ROLE(_CHECKER)?$';
DELETE FROM permission WHERE code ~ '^(PERMISSIONS|ENABLE|DISABLE)_ROLE(_CHECKER)?$';
DELETE FROM principal_role WHERE principal_type = 'USER';
DROP TABLE app_user;
