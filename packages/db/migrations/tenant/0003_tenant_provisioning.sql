CREATE FUNCTION tenant.is_provisioning_target(expected_shard uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM tenant.shard_identity WHERE singleton AND shard_id = expected_shard)
    AND current_setting('transaction_read_only') = 'off'
$$;

CREATE FUNCTION tenant.provision_scope(expected_shard uuid, org uuid, workspace uuid, version integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NOT tenant.is_provisioning_target(expected_shard) THEN RETURN false; END IF;
  IF workspace IS NULL THEN
    INSERT INTO tenant.organization_routes (organization_id, routing_version, enabled) VALUES (org, version, true)
      ON CONFLICT (organization_id) DO NOTHING;
  END IF;
  -- A retry may reuse an exact route. A disabled or newer route is never rewritten.
  PERFORM 1 FROM tenant.organization_routes
    WHERE organization_id = org AND routing_version = version AND enabled FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF workspace IS NOT NULL THEN
    PERFORM set_config('app.organization_id', org::text, true), set_config('app.workspace_id', workspace::text, true);
    INSERT INTO tenant.workspaces (organization_id, id) VALUES (org, workspace)
      ON CONFLICT (organization_id, id) DO NOTHING;
  END IF;
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION tenant.is_provisioning_target(uuid), tenant.provision_scope(uuid, uuid, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  runtime_role text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant.is_provisioning_target(uuid),
    tenant.provision_scope(uuid, uuid, uuid, integer) TO %I', runtime_role);
END
$$;
