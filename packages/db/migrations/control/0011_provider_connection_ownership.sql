-- The existing reservation remains the sole authority for external resources.
-- Only the schema owner / a future trusted provisioning adapter may attach it.
ALTER TABLE webhook_directory.bindings
  ADD COLUMN connection_id uuid,
  ADD COLUMN connection_revision integer,
  ADD COLUMN capabilities text[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT binding_connection_proof CHECK (
    (connection_id IS NULL AND connection_revision IS NULL AND capabilities = '{}') OR
    (connection_id IS NOT NULL AND connection_revision IS NOT NULL AND connection_revision > 1
      AND capabilities = ARRAY['webhooks']::text[])),
  ADD CONSTRAINT binding_connection_unique UNIQUE (connection_id);

CREATE OR REPLACE FUNCTION webhook_directory.protect_binding()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Revoke webhook bindings instead of deleting them' USING ERRCODE = '23514';
  END IF;
  IF ROW(NEW.id, NEW.provider, NEW.account_ref, NEW.resource_ref, NEW.organization_id, NEW.workspace_id, NEW.actor_id)
      IS DISTINCT FROM ROW(OLD.id, OLD.provider, OLD.account_ref, OLD.resource_ref, OLD.organization_id, OLD.workspace_id, OLD.actor_id)
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at)
    OR (OLD.connection_id IS NOT NULL AND ROW(NEW.connection_id, NEW.connection_revision, NEW.capabilities)
      IS DISTINCT FROM ROW(OLD.connection_id, OLD.connection_revision, OLD.capabilities))
    OR (OLD.revoked_at IS NOT NULL AND NEW.connection_id IS DISTINCT FROM OLD.connection_id) THEN
    RAISE EXCEPTION 'Webhook binding identity and revocation are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

-- Scope and processing actor are resolved here, never accepted as an ownership claim.
CREATE FUNCTION webhook_directory.connection_proof(connection uuid, actor uuid, org uuid, workspace uuid)
RETURNS TABLE ("bindingId" uuid, "connectionId" uuid, revision integer, provider text, capabilities text[], "expiresAt" text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT b.id, b.connection_id, b.connection_revision, b.provider, b.capabilities,
    (transaction_timestamp() + interval '2 seconds')::text
  FROM webhook_directory.bindings b
  WHERE b.connection_id = connection AND b.actor_id = actor
    AND b.organization_id = org AND b.workspace_id = workspace AND b.revoked_at IS NULL
    AND control.can_access_workspace(actor, org, workspace, true)
$$;

-- Worker/ingress lookup also distinguishes unlinked legacy synthetic bindings.
CREATE FUNCTION webhook_directory.binding_connection(binding uuid, actor uuid, org uuid, workspace uuid)
RETURNS TABLE ("bindingId" uuid, "connectionId" uuid, revision integer, provider text, capabilities text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT b.id, b.connection_id, b.connection_revision, b.provider, b.capabilities
  FROM webhook_directory.bindings b WHERE b.id = binding AND b.actor_id = actor
    AND b.organization_id = org AND b.workspace_id = workspace AND b.revoked_at IS NULL
    AND control.can_access_workspace(actor, org, workspace, true)
$$;
REVOKE ALL ON FUNCTION webhook_directory.connection_proof(uuid, uuid, uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION webhook_directory.binding_connection(uuid, uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE runtime text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION webhook_directory.connection_proof(uuid,uuid,uuid,uuid), webhook_directory.binding_connection(uuid,uuid,uuid,uuid) TO %I', runtime);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'control_job_worker') THEN
    GRANT EXECUTE ON FUNCTION webhook_directory.binding_connection(uuid,uuid,uuid,uuid) TO control_job_worker;
  END IF;
END
$$;
