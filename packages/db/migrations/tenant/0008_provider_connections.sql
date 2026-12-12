-- Connection metadata belongs to the tenant primary. External resource ownership
-- continues to live in webhook_directory.bindings on the control primary.
CREATE TABLE tenant.provider_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('facebook', 'instagram', 'linkedin', 'google_ads',
    'google_business_profile', 'youtube', 'whatsapp_business', 'synthetic')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'expired', 'revoked', 'disconnected', 'error')),
  authorization_revision integer NOT NULL DEFAULT 1 CHECK (authorization_revision > 0),
  binding_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES tenant.workspaces (organization_id, id)
);

ALTER TABLE tenant.provider_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.provider_connections FORCE ROW LEVEL SECURITY;
CREATE POLICY provider_connections_scope ON tenant.provider_connections
  USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid
    AND workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

-- Enforce immutable ownership and invalidate stale authorization decisions on
-- every transition, even when a caller bypasses the TypeScript service.
CREATE FUNCTION tenant.protect_provider_connection()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Disconnect provider connections instead of deleting them' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.authorization_revision <> 1 OR NEW.binding_id IS NOT NULL THEN
      RAISE EXCEPTION 'Provider connections must start pending' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Live providers have no approved adapter. A synthetic row alone grants nothing:
  -- every use must match the immutable control-primary reservation and revision.
  IF NEW.status = 'active' AND (NEW.provider <> 'synthetic' OR NEW.binding_id IS NULL) THEN
    RAISE EXCEPTION 'Provider activation is unavailable' USING ERRCODE = '42501';
  END IF;
  IF ROW(NEW.id, NEW.organization_id, NEW.workspace_id, NEW.provider, NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id, OLD.organization_id, OLD.workspace_id, OLD.provider, OLD.created_at)
    OR (OLD.binding_id IS NOT NULL AND NEW.binding_id IS DISTINCT FROM OLD.binding_id)
    OR (NEW.binding_id IS DISTINCT FROM OLD.binding_id AND NEW.status <> 'active')
    OR NEW.authorization_revision <> OLD.authorization_revision + 1
    OR NOT (CASE OLD.status
      WHEN 'pending' THEN NEW.status IN ('active', 'error', 'disconnected')
      WHEN 'active' THEN NEW.status IN ('expired', 'revoked', 'disconnected', 'error')
      WHEN 'expired' THEN NEW.status IN ('pending', 'revoked', 'disconnected')
      WHEN 'revoked' THEN NEW.status = 'disconnected'
      WHEN 'error' THEN NEW.status IN ('pending', 'revoked', 'disconnected')
      ELSE false END) THEN
    RAISE EXCEPTION 'Invalid provider connection transition' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END
$$;

-- Narrow worker fence; holds the row through the surrounding tenant transaction.
-- FORCE RLS stays enabled, including for this owner routine.
CREATE FUNCTION tenant_jobs.connection_allows(org uuid, workspace uuid, connection uuid, binding uuid, revision integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE found_id uuid;
  old_org text := current_setting('app.organization_id', true);
  old_workspace text := current_setting('app.workspace_id', true);
BEGIN
  PERFORM set_config('app.organization_id', org::text, true), set_config('app.workspace_id', workspace::text, true);
  SELECT id INTO found_id FROM tenant.provider_connections
    WHERE id = connection AND organization_id = org AND workspace_id = workspace
      AND binding_id = binding AND authorization_revision = revision AND status = 'active' AND provider = 'synthetic'
    FOR SHARE;
  PERFORM set_config('app.organization_id', coalesce(old_org, ''), true),
    set_config('app.workspace_id', coalesce(old_workspace, ''), true);
  RETURN found_id IS NOT NULL;
END
$$;
REVOKE ALL ON FUNCTION tenant_jobs.connection_allows(uuid,uuid,uuid,uuid,integer) FROM PUBLIC;
DO $$
DECLARE runtime_role text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant_jobs.connection_allows(uuid,uuid,uuid,uuid,integer) TO %I', runtime_role);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shard_job_worker') THEN
    GRANT EXECUTE ON FUNCTION tenant_jobs.connection_allows(uuid,uuid,uuid,uuid,integer) TO shard_job_worker;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION tenant.protect_provider_connection() FROM PUBLIC;
CREATE TRIGGER protect_provider_connection BEFORE INSERT OR UPDATE OR DELETE ON tenant.provider_connections
  FOR EACH ROW EXECUTE FUNCTION tenant.protect_provider_connection();

CREATE CONSTRAINT TRIGGER provider_connection_authorization AFTER INSERT OR UPDATE ON tenant.provider_connections
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();

REVOKE ALL ON tenant.provider_connections FROM PUBLIC;
DO $$
DECLARE runtime_role text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT SELECT, INSERT, UPDATE ON tenant.provider_connections TO %I', runtime_role);
END
$$;
