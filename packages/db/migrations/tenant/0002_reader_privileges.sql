ALTER DEFAULT PRIVILEGES REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenant.route_matches(expected_shard uuid, expected_version integer, lock_for_write boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  scoped_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
BEGIN
  IF lock_for_write THEN
    IF session_user = 'shard_reader' THEN
      RAISE EXCEPTION 'Reader cannot lock a write route' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM tenant.organization_routes r JOIN tenant.shard_identity s ON s.singleton
    WHERE r.organization_id = scoped_org AND r.routing_version = expected_version
      AND r.enabled AND s.shard_id = expected_shard FOR SHARE OF r;
    RETURN FOUND;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM tenant.organization_routes r JOIN tenant.shard_identity s ON s.singleton
    WHERE r.organization_id = scoped_org AND r.routing_version = expected_version
      AND r.enabled AND s.shard_id = expected_shard
  );
END
$$;

DO $$
BEGIN
  IF current_user = 'shard_migrator' THEN
    GRANT USAGE ON SCHEMA tenant, tenant_meta TO shard_reader;
    GRANT SELECT ON tenant.workspaces, tenant.workspace_settings TO shard_reader;
    GRANT SELECT (version) ON tenant_meta.migration_history TO shard_reader;
    GRANT EXECUTE ON FUNCTION tenant.route_matches(uuid, integer, boolean) TO shard_reader;
  END IF;
END
$$;
