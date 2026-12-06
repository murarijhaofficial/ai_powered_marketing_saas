CREATE SCHEMA webhook_directory;
REVOKE ALL ON SCHEMA webhook_directory FROM PUBLIC;

CREATE TABLE webhook_directory.bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider = 'synthetic'),
  account_ref text NOT NULL CHECK (account_ref ~ '^[A-Za-z0-9_-]{1,80}$'),
  resource_ref text NOT NULL CHECK (resource_ref ~ '^[A-Za-z0-9_-]{1,80}$'),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES control.actors (id),
  revoked_at timestamptz,
  UNIQUE (provider, account_ref, resource_ref),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES control.workspaces (organization_id, id)
);

CREATE FUNCTION webhook_directory.protect_binding()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Revoke webhook bindings instead of deleting them' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.id, NEW.provider, NEW.account_ref, NEW.resource_ref, NEW.organization_id, NEW.workspace_id, NEW.actor_id)
      IS DISTINCT FROM ROW(OLD.id, OLD.provider, OLD.account_ref, OLD.resource_ref, OLD.organization_id, OLD.workspace_id, OLD.actor_id)
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'Webhook binding identity and revocation are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER protect_webhook_binding BEFORE UPDATE OR DELETE ON webhook_directory.bindings
  FOR EACH ROW EXECUTE FUNCTION webhook_directory.protect_binding();

CREATE FUNCTION webhook_directory.resolve(kind text, account text, resource text)
RETURNS TABLE ("id" uuid, "organizationId" uuid, "workspaceId" uuid, "actorId" uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT b.id, b.organization_id, b.workspace_id, b.actor_id FROM webhook_directory.bindings b
  WHERE b.provider = kind AND b.account_ref = account AND b.resource_ref = resource AND b.revoked_at IS NULL
    AND control.can_access_workspace(b.actor_id, b.organization_id, b.workspace_id, true)
$$;

CREATE FUNCTION webhook_directory.authorize(binding uuid, actor uuid, org uuid, workspace uuid,
  shard uuid, epoch integer, reference text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM webhook_directory.bindings b
    JOIN LATERAL webhook_directory.resolve(b.provider, b.account_ref, b.resource_ref) r ON r.id = b.id
    WHERE b.id = binding AND r."actorId" = actor AND r."organizationId" = org AND r."workspaceId" = workspace
  ) THEN job_directory.authorize(actor, org, workspace, shard, epoch, reference) ELSE 'denied' END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA webhook_directory FROM PUBLIC;
DO $$
DECLARE
  runtime text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA webhook_directory TO %I', runtime);
  EXECUTE format('GRANT EXECUTE ON FUNCTION webhook_directory.resolve(text, text, text) TO %I', runtime);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'control_job_worker') THEN
    GRANT USAGE ON SCHEMA webhook_directory TO control_job_worker;
    GRANT EXECUTE ON FUNCTION webhook_directory.authorize(uuid, uuid, uuid, uuid, uuid, integer, text) TO control_job_worker;
  END IF;
END
$$;
