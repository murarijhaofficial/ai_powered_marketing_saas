ALTER TABLE tenant.provider_connections
  ADD CONSTRAINT provider_connections_scope_id UNIQUE (organization_id, workspace_id, id);

CREATE TABLE tenant.provider_credentials (
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose = 'access_token'),
  connection_revision integer NOT NULL CHECK (connection_revision > 0),
  revision integer NOT NULL CHECK (revision > 0),
  expires_at_ms bigint NOT NULL CHECK (expires_at_ms BETWEEN 1 AND 253402300799999),
  envelope jsonb NOT NULL,
  key_id text GENERATED ALWAYS AS (envelope->>'keyId') STORED NOT NULL,
  PRIMARY KEY (organization_id, workspace_id, connection_id, purpose),
  FOREIGN KEY (organization_id, workspace_id, connection_id)
    REFERENCES tenant.provider_connections (organization_id, workspace_id, id)
);

ALTER TABLE tenant.provider_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.provider_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_credentials_scope ON tenant.provider_credentials
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

REVOKE ALL ON tenant.provider_credentials FROM PUBLIC;
CREATE CONSTRAINT TRIGGER provider_credential_authorization AFTER INSERT OR UPDATE ON tenant.provider_credentials
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();

-- The application obtains the actor and control-primary proof. These routines
-- independently fence the scoped connection and the deadline on the tenant primary.
CREATE FUNCTION tenant.require_credential_deadline()
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE deadline timestamptz := nullif(current_setting('app.authorization_expires_at', true), '')::timestamptz;
BEGIN
  IF deadline IS NULL OR NOT isfinite(deadline) OR deadline <= clock_timestamp()
    OR deadline > transaction_timestamp() + interval '2 seconds' THEN
    RAISE EXCEPTION 'Credential access denied' USING ERRCODE = '42501';
  END IF;
END
$$;

CREATE FUNCTION tenant.lock_credential_connection(connection uuid, binding uuid, connection_epoch integer)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM 1 FROM tenant.provider_connections AS c
    WHERE c.id = connection AND c.binding_id = binding AND c.authorization_revision = connection_epoch
      AND c.status = 'active' AND c.provider = 'synthetic'
    FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Credential access denied' USING ERRCODE = '42501'; END IF;
  PERFORM tenant.require_credential_deadline();
END
$$;

CREATE FUNCTION tenant.read_provider_credential(connection uuid, binding uuid, connection_epoch integer, expected_revision integer)
RETURNS TABLE (envelope jsonb, expires_at_ms text, remaining_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE credential tenant.provider_credentials%ROWTYPE;
BEGIN
  PERFORM tenant.lock_credential_connection(connection, binding, connection_epoch);
  SELECT c.* INTO credential FROM tenant.provider_credentials AS c
    WHERE c.connection_id = connection AND c.purpose = 'access_token'
      AND c.connection_revision = connection_epoch AND c.revision = expected_revision
    FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Credential access denied' USING ERRCODE = '42501'; END IF;
  PERFORM tenant.require_credential_deadline();
  remaining_ms := (credential.expires_at_ms - extract(epoch FROM clock_timestamp()) * 1000)::double precision;
  IF remaining_ms <= 0 THEN RAISE EXCEPTION 'Credential access denied' USING ERRCODE = '42501'; END IF;
  envelope := credential.envelope;
  expires_at_ms := credential.expires_at_ms::text;
  RETURN NEXT;
END
$$;

CREATE FUNCTION tenant.write_provider_credential(connection uuid, binding uuid, connection_epoch integer,
  expected_revision integer, expires_ms bigint, encrypted jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE next_revision integer;
BEGIN
  PERFORM tenant.lock_credential_connection(connection, binding, connection_epoch);
  IF expected_revision IS NULL OR expected_revision NOT BETWEEN 0 AND 2147483646
    OR expires_ms IS NULL OR expires_ms NOT BETWEEN 1 AND 253402300799999 THEN
    RAISE EXCEPTION 'Invalid credential metadata' USING ERRCODE = '23514';
  END IF;
  IF encrypted IS NULL OR jsonb_typeof(encrypted) <> 'object' THEN
    RAISE EXCEPTION 'Invalid credential envelope' USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(encrypted)) <> 6
    OR encrypted->'version' IS DISTINCT FROM '1'::jsonb
    OR encrypted->'algorithm' IS DISTINCT FROM '"aes-256-gcm"'::jsonb
    OR coalesce(jsonb_typeof(encrypted->'keyId') = 'string' AND encrypted->>'keyId' ~ '^[a-z0-9][a-z0-9_-]{0,63}$', false) = false
    OR coalesce(jsonb_typeof(encrypted->'nonce') = 'string' AND encrypted->>'nonce' ~ '^[A-Za-z0-9_-]{16}$', false) = false
    OR coalesce(jsonb_typeof(encrypted->'tag') = 'string' AND encrypted->>'tag' ~ '^[A-Za-z0-9_-]{22}$', false) = false
    OR NOT coalesce(jsonb_typeof(encrypted->'ciphertext') = 'string'
      AND length(encrypted->>'ciphertext') BETWEEN 2 AND 87382
      AND encrypted->>'ciphertext' ~ '^[A-Za-z0-9_-]+$', false) THEN
    RAISE EXCEPTION 'Invalid credential envelope' USING ERRCODE = '23514';
  END IF;
  IF expected_revision = 0 THEN
    INSERT INTO tenant.provider_credentials (organization_id, workspace_id, connection_id,
      purpose, connection_revision, revision, expires_at_ms, envelope)
    SELECT c.organization_id, c.workspace_id, c.id, 'access_token', connection_epoch, 1, expires_ms, encrypted
      FROM tenant.provider_connections AS c WHERE c.id = connection
    ON CONFLICT DO NOTHING RETURNING revision INTO next_revision;
  ELSE
    UPDATE tenant.provider_credentials AS c SET revision = c.revision + 1, expires_at_ms = expires_ms, envelope = encrypted
      WHERE c.connection_id = connection AND c.purpose = 'access_token'
        AND c.connection_revision = connection_epoch AND c.revision = expected_revision
    RETURNING c.revision INTO next_revision;
  END IF;
  PERFORM tenant.require_credential_deadline();
  IF expires_ms <= extract(epoch FROM clock_timestamp()) * 1000 THEN
    RAISE EXCEPTION 'Credential access denied' USING ERRCODE = '42501';
  END IF;
  IF next_revision IS NULL THEN RAISE EXCEPTION 'Credential revision conflict' USING ERRCODE = '40001'; END IF;
  RETURN next_revision;
END
$$;

REVOKE ALL ON FUNCTION tenant.require_credential_deadline(), tenant.lock_credential_connection(uuid,uuid,integer),
  tenant.read_provider_credential(uuid,uuid,integer,integer),
  tenant.write_provider_credential(uuid,uuid,integer,integer,bigint,jsonb) FROM PUBLIC;
DO $$
DECLARE runtime_role text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant.read_provider_credential(uuid,uuid,integer,integer),
    tenant.write_provider_credential(uuid,uuid,integer,integer,bigint,jsonb) TO %I', runtime_role);
END
$$;
