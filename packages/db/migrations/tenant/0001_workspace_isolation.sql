CREATE SCHEMA tenant;
REVOKE ALL ON SCHEMA tenant FROM PUBLIC;

CREATE TABLE tenant.shard_identity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  shard_id uuid NOT NULL UNIQUE
);

CREATE TABLE tenant.organization_routes (
  organization_id uuid PRIMARY KEY,
  routing_version integer NOT NULL CHECK (routing_version > 0),
  enabled boolean NOT NULL DEFAULT false
);

CREATE TABLE tenant.workspaces (
  organization_id uuid NOT NULL REFERENCES tenant.organization_routes (organization_id),
  id uuid NOT NULL,
  PRIMARY KEY (organization_id, id),
  UNIQUE (id)
);

CREATE TABLE tenant.workspace_settings (
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  PRIMARY KEY (organization_id, workspace_id),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES tenant.workspaces (organization_id, id)
);

ALTER TABLE tenant.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_scope ON tenant.workspaces
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND id = nullif(current_setting('app.workspace_id', true), '')::uuid);

ALTER TABLE tenant.workspace_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.workspace_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace_settings_scope ON tenant.workspace_settings
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
     AND workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

-- The write path locks the route row until commit. Updating enabled on the source
-- takes a conflicting lock, so an operator can fence writes before copying data.
CREATE FUNCTION tenant.route_matches(expected_shard uuid, expected_version integer, lock_for_write boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  scoped_org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
BEGIN
  IF lock_for_write THEN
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

REVOKE ALL ON FUNCTION tenant.route_matches(uuid, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenant.route_matches(uuid, integer, boolean) TO marketing_tenant_runtime;
GRANT USAGE ON SCHEMA tenant, tenant_meta TO marketing_tenant_runtime;
GRANT SELECT ON tenant.workspaces TO marketing_tenant_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON tenant.workspace_settings TO marketing_tenant_runtime;
GRANT SELECT (version) ON tenant_meta.migration_history TO marketing_tenant_runtime;
