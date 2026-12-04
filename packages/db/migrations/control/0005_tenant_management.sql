ALTER TABLE control.organizations
  ADD COLUMN provisioning_state text NOT NULL DEFAULT 'ready'
    CHECK (provisioning_state IN ('pending', 'failed', 'ready')),
  ADD COLUMN created_by uuid REFERENCES control.actors (id),
  ADD COLUMN creation_key uuid,
  ADD COLUMN requested_name text,
  ADD UNIQUE (created_by, creation_key);

ALTER TABLE control.workspaces
  ADD COLUMN provisioning_state text NOT NULL DEFAULT 'ready'
    CHECK (provisioning_state IN ('pending', 'failed', 'ready')),
  ADD COLUMN created_by uuid REFERENCES control.actors (id),
  ADD COLUMN creation_key uuid,
  ADD COLUMN requested_name text,
  ADD UNIQUE (organization_id, created_by, creation_key);

CREATE INDEX organization_memberships_actor_idx ON control.organization_memberships (actor_id, organization_id)
  WHERE revoked_at IS NULL;

ALTER TABLE control.auth_sessions ADD COLUMN selected_workspace_id uuid REFERENCES control.workspaces (id);

CREATE TABLE control.tenant_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id uuid NOT NULL REFERENCES control.actors (id),
  request_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  workspace_id uuid,
  event text NOT NULL CHECK (event IN ('organization_reserved', 'workspace_reserved', 'provision_failed',
    'provision_ready', 'organization_updated', 'workspace_updated', 'workspace_switched', 'membership_updated')),
  target_actor_id uuid,
  previous_role text,
  new_role text
);

CREATE OR REPLACE FUNCTION control.can_access_workspace(actor uuid, organization uuid, workspace uuid, writable boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1
    FROM control.workspaces w
    JOIN control.organizations o ON o.id = w.organization_id AND o.provisioning_state = 'ready'
    JOIN control.organization_memberships m ON m.organization_id = w.organization_id
      AND m.actor_id = actor AND m.revoked_at IS NULL
    JOIN control.actors a ON a.id = m.actor_id AND a.disabled_at IS NULL
    LEFT JOIN control.workspace_memberships g ON g.organization_id = w.organization_id
      AND g.workspace_id = w.id AND g.actor_id = m.actor_id AND g.revoked_at IS NULL
    WHERE w.organization_id = organization AND w.id = workspace AND w.provisioning_state = 'ready'
      AND (m.role IN ('owner', 'admin') OR g.role = 'editor' OR (g.role = 'viewer' AND writable IS FALSE))
  )
$$;

CREATE FUNCTION control.workspace_is_ready(org uuid, workspace uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM control.workspaces w JOIN control.organizations o ON o.id = w.organization_id
    WHERE o.id = org AND w.id = workspace AND o.provisioning_state = 'ready' AND w.provisioning_state = 'ready'
  )
$$;

-- Mutations lock the actor first, matching session revocation, then the organization.
CREATE FUNCTION control.management_actor(digest text, writable boolean)
RETURNS uuid LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.auth_session_actor(digest);
BEGIN
  IF actor IS NOT NULL AND writable THEN
    PERFORM 1 FROM control.actors WHERE id = actor FOR UPDATE;
    actor := control.auth_session_actor(digest);
  END IF;
  IF actor IS NULL THEN
    RAISE EXCEPTION 'Session unavailable' USING ERRCODE = 'P0301';
  END IF;
  RETURN actor;
END
$$;

CREATE FUNCTION control.management_role(actor uuid, org uuid, writable boolean)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  membership_role text;
BEGIN
  IF writable THEN
    PERFORM 1 FROM control.organizations WHERE id = org AND provisioning_state = 'ready' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Organization unavailable' USING ERRCODE = 'P0302'; END IF;
  END IF;
  SELECT m.role INTO membership_role FROM control.organization_memberships m
    JOIN control.organizations o ON o.id = m.organization_id AND o.provisioning_state = 'ready'
    WHERE m.organization_id = org AND m.actor_id = actor AND m.revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Organization unavailable' USING ERRCODE = 'P0302'; END IF;
  RETURN membership_role;
END
$$;

CREATE FUNCTION control.management_organizations(digest text, org uuid, after_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, false);
  result jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(to_jsonb(entry) ORDER BY entry.id), '[]'::jsonb) INTO result FROM (
    SELECT o.id, o.name, m.role FROM control.organizations o
    JOIN control.organization_memberships m ON m.organization_id = o.id
    WHERE m.actor_id = actor AND m.revoked_at IS NULL AND o.provisioning_state = 'ready'
      AND (org IS NULL OR o.id = org) AND (after_id IS NULL OR o.id > after_id)
    ORDER BY o.id LIMIT 101
  ) entry;
  RETURN result;
END
$$;

CREATE FUNCTION control.management_workspaces(digest text, org uuid, workspace uuid, after_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, false);
  result jsonb;
BEGIN
  PERFORM control.management_role(actor, org, false);
  SELECT coalesce(jsonb_agg(to_jsonb(entry) ORDER BY entry.id), '[]'::jsonb) INTO result FROM (
    SELECT w.id, w.name, w.organization_id AS "organizationId" FROM control.workspaces w
    WHERE w.organization_id = org AND (workspace IS NULL OR w.id = workspace) AND (after_id IS NULL OR w.id > after_id)
      AND control.can_access_workspace(actor, org, w.id, false)
    ORDER BY w.id LIMIT 101
  ) entry;
  RETURN result;
END
$$;

CREATE FUNCTION control.reserve_organization(digest text, key uuid, label text, candidate uuid, request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  org control.organizations%ROWTYPE;
BEGIN
  SELECT * INTO org FROM control.organizations WHERE created_by = actor AND creation_key = key;
  IF NOT FOUND THEN
    IF candidate IS NULL THEN RETURN NULL; END IF;
    PERFORM 1 FROM control.shards WHERE id = candidate AND lifecycle = 'active' FOR SHARE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    INSERT INTO control.organizations (name, provisioning_state, created_by, creation_key, requested_name)
      VALUES (label, 'pending', actor, key, label) RETURNING * INTO org;
    INSERT INTO control.organization_memberships (organization_id, actor_id, role) VALUES (org.id, actor, 'owner');
    INSERT INTO control.organization_shards (organization_id, shard_id, status) VALUES (org.id, candidate, 'paused');
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, event)
      VALUES (actor, request, org.id, 'organization_reserved');
  END IF;
  PERFORM 1 FROM control.organization_memberships WHERE organization_id = org.id AND actor_id = actor AND revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Organization unavailable' USING ERRCODE = 'P0302'; END IF;
  IF org.requested_name <> label THEN RAISE EXCEPTION 'Creation key already used' USING ERRCODE = 'P0304'; END IF;
  RETURN jsonb_build_object('id', org.id, 'state', org.provisioning_state);
END
$$;

CREATE FUNCTION control.reserve_workspace(digest text, org uuid, key uuid, label text, request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  membership_role text := control.management_role(actor, org, true);
  space control.workspaces%ROWTYPE;
BEGIN
  IF membership_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Management permission required' USING ERRCODE = 'P0303';
  END IF;
  SELECT * INTO space FROM control.workspaces WHERE organization_id = org AND created_by = actor AND creation_key = key;
  IF NOT FOUND THEN
    INSERT INTO control.workspaces (name, organization_id, provisioning_state, created_by, creation_key, requested_name)
      VALUES (label, org, 'pending', actor, key, label) RETURNING * INTO space;
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event)
      VALUES (actor, request, org, space.id, 'workspace_reserved');
  END IF;
  IF space.requested_name <> label THEN RAISE EXCEPTION 'Creation key already used' USING ERRCODE = 'P0304'; END IF;
  RETURN jsonb_build_object('id', space.id, 'state', space.provisioning_state);
END
$$;

CREATE FUNCTION control.provision_target(digest text, org uuid, workspace uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, false);
  result jsonb;
BEGIN
  IF workspace IS NULL THEN
    PERFORM 1 FROM control.organizations WHERE id = org AND created_by = actor;
    IF NOT FOUND THEN RAISE EXCEPTION 'Organization unavailable' USING ERRCODE = 'P0302'; END IF;
  ELSIF control.management_role(actor, org, false) NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Management permission required' USING ERRCODE = 'P0303';
  END IF;
  SELECT jsonb_build_object('shardId', s.id, 'reference', s.primary_ref,
    'version', a.routing_version + CASE WHEN workspace IS NULL AND a.status = 'paused' THEN 1 ELSE 0 END,
    'state', CASE WHEN workspace IS NULL THEN o.provisioning_state ELSE w.provisioning_state END)
    INTO result
  FROM control.organization_shards a JOIN control.shards s ON s.id = a.shard_id
    JOIN control.organizations o ON o.id = a.organization_id
    LEFT JOIN control.workspaces w ON w.organization_id = o.id AND w.id = workspace AND w.created_by = actor
  WHERE a.organization_id = org AND s.lifecycle IN ('active', 'draining')
    AND ((workspace IS NULL AND (o.provisioning_state = 'ready' OR a.status = 'paused'))
      OR (w.id IS NOT NULL AND a.status = 'active'));
  RETURN result;
END
$$;

CREATE FUNCTION control.finish_provision(digest text, org uuid, workspace uuid, expected_shard uuid,
  expected_version integer, succeeded boolean, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  target jsonb;
  next_state text := CASE WHEN succeeded THEN 'ready' ELSE 'failed' END;
  changed boolean;
BEGIN
  -- Serialize publication with other management calls and directory changes.
  PERFORM 1 FROM control.organizations WHERE id = org FOR UPDATE;
  PERFORM 1 FROM control.organization_shards a JOIN control.shards s ON s.id = a.shard_id
    WHERE a.organization_id = org FOR UPDATE OF a FOR SHARE OF s;
  target := control.provision_target(digest, org, workspace);
  IF target->>'state' = 'ready' THEN RETURN; END IF;
  IF succeeded AND (target IS NULL OR (target->>'shardId')::uuid IS DISTINCT FROM expected_shard
      OR (target->>'version')::integer IS DISTINCT FROM expected_version) THEN
    RAISE EXCEPTION 'Provisioning route changed' USING ERRCODE = 'P0306';
  END IF;

  IF workspace IS NULL THEN
    UPDATE control.organizations SET provisioning_state = next_state
      WHERE id = org AND created_by = actor AND provisioning_state NOT IN ('ready', next_state);
    changed := FOUND;
    IF changed AND succeeded THEN
      UPDATE control.organization_shards SET status = 'active', routing_version = expected_version WHERE organization_id = org;
    END IF;
  ELSE
    UPDATE control.workspaces SET provisioning_state = next_state
      WHERE organization_id = org AND id = workspace AND created_by = actor AND provisioning_state NOT IN ('ready', next_state);
    changed := FOUND;
  END IF;
  IF changed THEN
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event)
      VALUES (actor, request, org, workspace, CASE WHEN succeeded THEN 'provision_ready' ELSE 'provision_failed' END);
  END IF;
END
$$;

CREATE FUNCTION control.rename_tenant(digest text, org uuid, workspace uuid, label text, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
BEGIN
  IF control.management_role(actor, org, true) NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Management permission required' USING ERRCODE = 'P0303';
  END IF;
  IF workspace IS NULL THEN
    UPDATE control.organizations SET name = label WHERE id = org AND name <> label;
  ELSE
    PERFORM 1 FROM control.workspaces WHERE organization_id = org AND id = workspace AND provisioning_state = 'ready';
    IF NOT FOUND THEN RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = 'P0302'; END IF;
    UPDATE control.workspaces SET name = label WHERE organization_id = org AND id = workspace AND name <> label;
  END IF;
  IF FOUND THEN
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event)
      VALUES (actor, request, org, workspace, CASE WHEN workspace IS NULL THEN 'organization_updated' ELSE 'workspace_updated' END);
  END IF;
END
$$;

CREATE FUNCTION control.guard_last_owner() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.organization_id <> OLD.organization_id OR NEW.actor_id <> OLD.actor_id) THEN
    RAISE EXCEPTION 'Membership identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.role = 'owner' AND OLD.revoked_at IS NULL THEN
    IF TG_OP = 'DELETE' OR NEW.role <> 'owner' OR NEW.revoked_at IS NOT NULL THEN
      PERFORM 1 FROM control.organizations WHERE id = OLD.organization_id FOR UPDATE;
      IF NOT EXISTS (
        SELECT 1 FROM control.organization_memberships m JOIN control.actors a ON a.id = m.actor_id
        WHERE m.organization_id = OLD.organization_id AND m.actor_id <> OLD.actor_id
          AND m.role = 'owner' AND m.revoked_at IS NULL AND a.disabled_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Organization requires an active owner' USING ERRCODE = 'P0305';
      END IF;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER guard_last_owner BEFORE UPDATE OR DELETE ON control.organization_memberships
  FOR EACH ROW EXECUTE FUNCTION control.guard_last_owner();

CREATE FUNCTION control.change_organization_membership(digest text, org uuid, target_actor uuid, new_role text, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  previous_role text;
BEGIN
  IF control.management_role(actor, org, true) <> 'owner' THEN
    RAISE EXCEPTION 'Owner permission required' USING ERRCODE = 'P0303';
  END IF;
  IF new_role IS NOT NULL AND new_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'Invalid membership role' USING ERRCODE = '23514';
  END IF;
  SELECT role INTO previous_role FROM control.organization_memberships
    WHERE organization_id = org AND actor_id = target_actor AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Membership unavailable' USING ERRCODE = 'P0302'; END IF;
  IF previous_role IS DISTINCT FROM new_role THEN
    UPDATE control.organization_memberships SET role = coalesce(new_role, role),
      revoked_at = CASE WHEN new_role IS NULL THEN clock_timestamp() END
      WHERE organization_id = org AND actor_id = target_actor;
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, event,
      target_actor_id, previous_role, new_role)
      VALUES (actor, request, org, 'membership_updated', target_actor, previous_role, new_role);
  END IF;
END
$$;

CREATE FUNCTION control.select_workspace(digest text, org uuid, workspace uuid, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
BEGIN
  PERFORM control.management_role(actor, org, true);
  IF NOT control.can_access_workspace(actor, org, workspace, false) THEN
    RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = 'P0302';
  END IF;
  PERFORM 1 FROM control.organization_shards a JOIN control.shards s ON s.id = a.shard_id
    WHERE a.organization_id = org AND a.status = 'active' AND s.lifecycle IN ('active', 'draining') FOR SHARE OF a, s;
  IF NOT FOUND THEN RAISE EXCEPTION 'Workspace route unavailable' USING ERRCODE = 'P0306'; END IF;
  UPDATE control.auth_sessions SET selected_workspace_id = workspace
    WHERE token_digest = digest AND selected_workspace_id IS DISTINCT FROM workspace;
  IF FOUND THEN
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event)
      VALUES (actor, request, org, workspace, 'workspace_switched');
  END IF;
END
$$;

CREATE FUNCTION control.selected_workspace(digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, false);
  result jsonb;
BEGIN
  SELECT jsonb_build_object('id', w.id, 'organizationId', w.organization_id, 'name', w.name) INTO result
  FROM control.auth_sessions session
  JOIN control.workspaces w ON w.id = session.selected_workspace_id
  JOIN control.organization_shards a ON a.organization_id = w.organization_id
  JOIN control.shards s ON s.id = a.shard_id
  WHERE session.token_digest = digest AND a.status = 'active' AND s.lifecycle IN ('active', 'draining')
    AND control.can_access_workspace(actor, w.organization_id, w.id, false);
  RETURN result;
END
$$;

REVOKE ALL ON FUNCTION control.management_actor(text, boolean), control.management_role(uuid, uuid, boolean),
  control.guard_last_owner() FROM PUBLIC;

DO $$
DECLARE
  runtime_role text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
  routines text := 'control.management_organizations(text, uuid, uuid), control.management_workspaces(text, uuid, uuid, uuid),
    control.reserve_organization(text, uuid, text, uuid, uuid), control.reserve_workspace(text, uuid, uuid, text, uuid),
    control.provision_target(text, uuid, uuid), control.finish_provision(text, uuid, uuid, uuid, integer, boolean, uuid),
    control.rename_tenant(text, uuid, uuid, text, uuid), control.change_organization_membership(text, uuid, uuid, text, uuid),
    control.select_workspace(text, uuid, uuid, uuid), control.selected_workspace(text), control.workspace_is_ready(uuid, uuid)';
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION ' || routines || ' FROM PUBLIC';
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routines, runtime_role);
END
$$;
