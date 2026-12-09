-- BR-PLT-01 tightened for capability schemas (S11, ADR-011): `__` separates a tenant's core schema
-- t_<key> from its capability schemas t_<key>__<capability>, so a tenant key may not contain it.

-- migrate:up
ALTER TABLE tenant ADD CONSTRAINT tenant_key_no_separator CHECK (position('__' IN key) = 0);

-- migrate:down
ALTER TABLE tenant DROP CONSTRAINT tenant_key_no_separator;
