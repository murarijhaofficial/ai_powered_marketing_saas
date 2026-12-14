-- Rotation changes only the encryption wrapper. Compare the authenticated source
-- as well as its revision so two rotations of the same revision cannot overwrite each other.
CREATE FUNCTION tenant.rotate_provider_credential(connection uuid, binding uuid, connection_epoch integer,
  expected_revision integer, expires_ms bigint, previous_envelope jsonb, encrypted jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM tenant.lock_credential_connection(connection, binding, connection_epoch);
  IF encrypted IS NULL OR jsonb_typeof(encrypted) <> 'object' THEN
    RAISE EXCEPTION 'Invalid credential envelope' USING ERRCODE = '23514';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(encrypted)) <> 6
    OR encrypted->'version' IS DISTINCT FROM '1'::jsonb
    OR encrypted->'algorithm' IS DISTINCT FROM '"aes-256-gcm"'::jsonb
    OR NOT coalesce(jsonb_typeof(encrypted->'keyId') = 'string' AND encrypted->>'keyId' ~ '^[a-z0-9][a-z0-9_-]{0,63}$', false)
    OR encrypted->'keyId' IS NOT DISTINCT FROM previous_envelope->'keyId'
    OR NOT coalesce(jsonb_typeof(encrypted->'nonce') = 'string' AND encrypted->>'nonce' ~ '^[A-Za-z0-9_-]{16}$', false)
    OR NOT coalesce(jsonb_typeof(encrypted->'tag') = 'string' AND encrypted->>'tag' ~ '^[A-Za-z0-9_-]{22}$', false)
    OR NOT coalesce(jsonb_typeof(encrypted->'ciphertext') = 'string'
      AND length(encrypted->>'ciphertext') BETWEEN 2 AND 87382
      AND encrypted->>'ciphertext' ~ '^[A-Za-z0-9_-]+$', false) THEN
    RAISE EXCEPTION 'Invalid credential envelope' USING ERRCODE = '23514';
  END IF;

  UPDATE tenant.provider_credentials AS c SET envelope = encrypted
    WHERE c.connection_id = connection AND c.purpose = 'access_token'
      AND c.connection_revision = connection_epoch AND c.revision = expected_revision
      AND c.expires_at_ms = expires_ms AND c.envelope = previous_envelope;
  IF NOT FOUND THEN RAISE EXCEPTION 'Credential revision conflict' USING ERRCODE = '40001'; END IF;
  PERFORM tenant.require_credential_deadline();
  IF expires_ms <= extract(epoch FROM clock_timestamp()) * 1000 THEN
    RAISE EXCEPTION 'Credential access denied' USING ERRCODE = '42501';
  END IF;
END
$$;

-- Lifecycle transitions hold the connection lock before touching credentials.
-- The connection's deferred authorization trigger also fences this deletion at commit.
CREATE FUNCTION tenant.clear_connection_credentials()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM tenant.provider_credentials AS c
    WHERE c.organization_id = OLD.organization_id AND c.workspace_id = OLD.workspace_id AND c.connection_id = OLD.id;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION tenant.clear_connection_credentials(),
  tenant.rotate_provider_credential(uuid,uuid,integer,integer,bigint,jsonb,jsonb) FROM PUBLIC;

CREATE TRIGGER clear_connection_credentials AFTER UPDATE OF authorization_revision ON tenant.provider_connections
  FOR EACH ROW WHEN (OLD.authorization_revision IS DISTINCT FROM NEW.authorization_revision)
  EXECUTE FUNCTION tenant.clear_connection_credentials();

DO $$
DECLARE runtime_role text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant.rotate_provider_credential(uuid,uuid,integer,integer,bigint,jsonb,jsonb) TO %I', runtime_role);
END
$$;
