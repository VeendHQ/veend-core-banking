-- Roles and permissions (platform-core §5 and §10, security-tenancy §2). Permission codes are
-- Fineract's `ACTION_ENTITY` form, so migrated m_role / m_permission data maps directly; `<code>_CHECKER`
-- is the checker permission. ALL_FUNCTIONS grants everything and ALL_FUNCTIONS_READ every READ_*, as in
-- Fineract. Later slices add their entities' permissions in their own migrations.
-- [A version] exact codes per the Fineract version pinned by D12.

-- migrate:up
CREATE TABLE permission (
  code              TEXT    PRIMARY KEY CHECK (code ~ '^[A-Z][A-Z0-9_]*$'),
  "grouping"        TEXT    NOT NULL,
  entity            TEXT,
  action            TEXT,
  can_maker_checker BOOLEAN NOT NULL DEFAULT false
);

CREATE TABLE role (
  id          BIGSERIAL PRIMARY KEY,
  name        TEXT      NOT NULL UNIQUE CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  description TEXT,
  disabled    BOOLEAN   NOT NULL DEFAULT false
);

CREATE TABLE role_permission (
  role_id         BIGINT NOT NULL REFERENCES role (id) ON DELETE CASCADE,
  permission_code TEXT   NOT NULL REFERENCES permission (code),
  PRIMARY KEY (role_id, permission_code)
);

-- Who holds which role. SERVICE principals are platform.oauth_client ids; USER principals arrive with
-- the user store.
CREATE TABLE principal_role (
  principal_type TEXT   NOT NULL CHECK (principal_type IN ('USER', 'SERVICE')),
  principal_id   TEXT   NOT NULL,
  role_id        BIGINT NOT NULL REFERENCES role (id) ON DELETE CASCADE,
  PRIMARY KEY (principal_type, principal_id, role_id)
);

WITH entity ("grouping", entity, actions) AS (
  VALUES
    ('portfolio',     'CLIENT',        ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('portfolio',     'LOAN',          ARRAY['CREATE', 'UPDATE', 'DELETE', 'APPROVE', 'UNDOAPPROVAL', 'REJECT',
                                             'DISBURSE', 'REPAYMENT', 'ADJUST', 'WRITEOFF']),
    ('portfolio',     'LOANPRODUCT',   ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('portfolio',     'CHARGE',        ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('accounting',    'GLACCOUNT',     ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('accounting',    'JOURNALENTRY',  ARRAY['CREATE', 'REVERSE']),
    ('accounting',    'GLCLOSURE',     ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('accounting',    'PROVISIONING',  ARRAY['CREATE', 'DELETE']),
    ('organisation',  'OFFICE',        ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('organisation',  'STAFF',         ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('organisation',  'PAYMENTTYPE',   ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('organisation',  'BUSINESS_DATE', ARRAY['UPDATE']),
    ('authorisation', 'USER',          ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('authorisation', 'ROLE',          ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('authorisation', 'MAKERCHECKER',  ARRAY['UPDATE']),
    ('configuration', 'CONFIGURATION', ARRAY['UPDATE']),
    ('configuration', 'WEBHOOK',       ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('report',        'REPORT',        ARRAY['CREATE', 'UPDATE', 'DELETE']),
    ('special',       'AUDIT',         ARRAY[]::TEXT[])
),
maker AS (
  SELECT e."grouping", e.entity, a AS action FROM entity e, unnest(e.actions) AS a
)
INSERT INTO permission (code, "grouping", entity, action, can_maker_checker)
SELECT 'READ_' || entity, "grouping", entity, 'READ', false FROM entity
UNION ALL
SELECT action || '_' || entity, "grouping", entity, action, true FROM maker
UNION ALL
SELECT action || '_' || entity || '_CHECKER', "grouping", entity, action || '_CHECKER', false FROM maker
UNION ALL
VALUES ('ALL_FUNCTIONS', 'special', NULL, NULL, false),
       ('ALL_FUNCTIONS_READ', 'special', NULL, 'READ', false),
       ('CHECKER_SUPER_USER', 'special', NULL, NULL, false);

-- The permission catalogue is owned by migrations: application code may read it, never change it.
DO $$ BEGIN
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON permission FROM %I', current_setting('fineract_mod.tenant_role'));
END $$;

-- migrate:down
DROP TABLE principal_role;
DROP TABLE role_permission;
DROP TABLE role;
DROP TABLE permission;
