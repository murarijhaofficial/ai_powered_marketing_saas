-- A future trusted verifier records the exact address it verified. Registration leaves it null.
ALTER TABLE control.auth_credentials ADD COLUMN verified_email text
  CHECK (verified_email IS NULL OR verified_email = email);

CREATE TABLE control.invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES control.organizations (id),
  workspace_id uuid,
  FOREIGN KEY (organization_id, workspace_id) REFERENCES control.workspaces (organization_id, id),
  email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  role text NOT NULL CHECK ((workspace_id IS NULL AND role IN ('admin', 'member'))
    OR (workspace_id IS NOT NULL AND role IN ('editor', 'viewer'))),
  issued_by uuid NOT NULL REFERENCES control.actors (id),
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  sent_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  send_count integer NOT NULL DEFAULT 1 CHECK (send_count BETWEEN 1 AND 3),
  revoked_at timestamptz,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES control.actors (id),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL)),
  CHECK (revoked_at IS NULL OR accepted_at IS NULL)
);
CREATE INDEX invitations_scope_list_idx ON control.invitations (organization_id, workspace_id, id);
CREATE INDEX invitations_recipient_idx ON control.invitations (organization_id, email, workspace_id, sent_at DESC);

ALTER TABLE control.tenant_audit_events DROP CONSTRAINT tenant_audit_events_event_check,
  ADD COLUMN invitation_id uuid,
  ADD CHECK (event IN ('organization_reserved', 'workspace_reserved', 'provision_failed',
    'provision_ready', 'organization_updated', 'workspace_updated', 'workspace_switched', 'membership_updated',
    'workspace_membership_updated', 'invitation_created', 'invitation_resent', 'invitation_revoked', 'invitation_accepted'));

-- Existing role checks resolve against the ready organization. All writes share its row lock.
CREATE FUNCTION control.assert_membership_manager(actor uuid, org uuid, workspace uuid, writable boolean,
  owner_only boolean DEFAULT false) RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor_role text := control.management_role(actor, org, writable);
BEGIN
  IF workspace IS NOT NULL AND NOT control.can_access_workspace(actor, org, workspace, false) THEN
    RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = 'P0302';
  END IF;
  IF actor_role NOT IN ('owner', 'admin') OR (owner_only AND actor_role <> 'owner') THEN
    RAISE EXCEPTION 'Management permission required' USING ERRCODE = 'P0303';
  END IF;
END
$$;

CREATE FUNCTION control.memberships(digest text, org uuid, workspace uuid, after_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM control.assert_membership_manager(control.management_actor(digest, false), org, workspace, false);
  RETURN (
    SELECT coalesce(jsonb_agg(to_jsonb(entry) ORDER BY entry.id), '[]')
    FROM (
      SELECT m.actor_id AS id, CASE WHEN workspace IS NULL OR m.role IN ('owner', 'admin')
        THEN m.role ELSE g.role END AS role
      FROM control.organization_memberships m
      JOIN control.actors a ON a.id = m.actor_id AND a.disabled_at IS NULL
      LEFT JOIN control.workspace_memberships g ON g.organization_id = org AND g.workspace_id = workspace
        AND g.actor_id = m.actor_id AND g.revoked_at IS NULL
      WHERE m.organization_id = org AND m.revoked_at IS NULL AND (after_id IS NULL OR m.actor_id > after_id)
        AND (workspace IS NULL OR m.role IN ('owner', 'admin') OR g.actor_id IS NOT NULL)
      ORDER BY m.actor_id LIMIT 101
    ) entry
  );
END
$$;

CREATE FUNCTION control.change_workspace_membership(digest text, org uuid, workspace uuid,
  target_actor uuid, new_role text, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  previous_role text;
BEGIN
  IF workspace IS NULL THEN RAISE EXCEPTION 'Workspace unavailable' USING ERRCODE = 'P0302'; END IF;
  PERFORM control.assert_membership_manager(actor, org, workspace, true);
  IF new_role IS NOT NULL AND new_role NOT IN ('editor', 'viewer') THEN
    RAISE EXCEPTION 'Invalid workspace role' USING ERRCODE = '23514';
  END IF;
  SELECT g.role INTO previous_role FROM control.workspace_memberships g
    JOIN control.organization_memberships m USING (organization_id, actor_id)
    WHERE g.organization_id = org AND g.workspace_id = workspace AND g.actor_id = target_actor
      AND g.revoked_at IS NULL AND m.revoked_at IS NULL AND m.role = 'member';
  IF NOT FOUND THEN RAISE EXCEPTION 'Membership unavailable' USING ERRCODE = 'P0302'; END IF;
  IF previous_role IS DISTINCT FROM new_role THEN
    UPDATE control.workspace_memberships SET role = coalesce(new_role, role),
      revoked_at = CASE WHEN new_role IS NULL THEN clock_timestamp() END
      WHERE organization_id = org AND workspace_id = workspace AND actor_id = target_actor;
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event,
      target_actor_id, previous_role, new_role)
      VALUES (actor, request, org, workspace, 'workspace_membership_updated', target_actor, previous_role, new_role);
  END IF;
END
$$;

-- Organization removal clears explicit grants so a later organization invite cannot revive them.
UPDATE control.workspace_memberships g SET revoked_at = m.revoked_at
  FROM control.organization_memberships m
  WHERE m.organization_id = g.organization_id AND m.actor_id = g.actor_id
    AND m.revoked_at IS NOT NULL AND g.revoked_at IS NULL;

CREATE FUNCTION control.invalidate_membership_invites() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'organization_memberships' THEN
    UPDATE control.workspace_memberships SET revoked_at = NEW.revoked_at
      WHERE organization_id = NEW.organization_id AND actor_id = NEW.actor_id AND revoked_at IS NULL;
    UPDATE control.invitations i SET revoked_at = NEW.revoked_at
      WHERE i.organization_id = NEW.organization_id AND i.revoked_at IS NULL AND i.accepted_at IS NULL
        AND (i.issued_by = NEW.actor_id OR i.email = (SELECT c.email FROM control.auth_credentials c WHERE c.actor_id = NEW.actor_id));
  ELSE
    UPDATE control.invitations i SET revoked_at = NEW.revoked_at
      WHERE i.organization_id = NEW.organization_id AND i.workspace_id = NEW.workspace_id
        AND i.revoked_at IS NULL AND i.accepted_at IS NULL
        AND i.email = (SELECT c.email FROM control.auth_credentials c WHERE c.actor_id = NEW.actor_id);
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER invalidate_organization_invites AFTER UPDATE OF revoked_at ON control.organization_memberships
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION control.invalidate_membership_invites();
CREATE TRIGGER invalidate_workspace_invites AFTER UPDATE OF revoked_at ON control.workspace_memberships
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION control.invalidate_membership_invites();

CREATE FUNCTION control.list_invitations(digest text, org uuid, workspace uuid, after_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM control.assert_membership_manager(control.management_actor(digest, false), org, workspace, false);
  RETURN (
    SELECT coalesce(jsonb_agg(to_jsonb(entry) ORDER BY entry.id), '[]')
    FROM (
      SELECT id, email, role, expires_at AS "expiresAt", sent_at AS "sentAt", send_count AS "sendCount",
        CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'revoked'
          WHEN expires_at <= statement_timestamp() THEN 'expired' ELSE 'pending' END AS status
      FROM control.invitations
      WHERE organization_id = org AND workspace_id IS NOT DISTINCT FROM workspace
        AND (after_id IS NULL OR id > after_id)
      ORDER BY id LIMIT 101
    ) entry
  );
END
$$;

CREATE FUNCTION control.issue_invitation(digest text, org uuid, workspace uuid, invite uuid,
  address text, invite_role text, token text, request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  entry control.invitations%ROWTYPE;
  sent timestamptz;
BEGIN
  PERFORM control.assert_membership_manager(actor, org, workspace, true);
  sent := clock_timestamp();
  IF invite IS NOT NULL THEN
    SELECT * INTO entry FROM control.invitations WHERE id = invite AND organization_id = org
      AND workspace_id IS NOT DISTINCT FROM workspace AND revoked_at IS NULL AND accepted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE = 'P0302'; END IF;
    address := entry.email;
    invite_role := entry.role;
  END IF;
  IF invite_role = 'admin' THEN
    PERFORM control.assert_membership_manager(actor, org, workspace, false, true);
  END IF;

  IF NOT control.auth_attempt(encode(sha256(convert_to('invite:actor:' || actor, 'UTF8')), 'hex'), 15)
    OR NOT control.auth_attempt(encode(sha256(convert_to('invite:org:' || org, 'UTF8')), 'hex'), 40)
    OR NOT control.auth_attempt(encode(sha256(convert_to('invite:recipient:' || org || ':' || address, 'UTF8')), 'hex'), 8)
  THEN RETURN jsonb_build_object('status', 'limited'); END IF;

  IF invite IS NULL THEN
    IF EXISTS (SELECT 1 FROM control.invitations i WHERE i.organization_id = org
      AND i.workspace_id IS NOT DISTINCT FROM workspace AND i.email = address
      AND (i.sent_at > sent - interval '15 minutes'
        OR (i.revoked_at IS NULL AND i.accepted_at IS NULL AND i.expires_at > sent)))
    THEN RETURN jsonb_build_object('status', 'suppressed'); END IF;
    -- A new invitation supersedes expired links for this address and scope.
    UPDATE control.invitations SET revoked_at = sent WHERE organization_id = org AND workspace_id IS NOT DISTINCT FROM workspace
      AND email = address AND revoked_at IS NULL AND accepted_at IS NULL;
    INSERT INTO control.invitations (organization_id, workspace_id, email, role, issued_by, token_digest, sent_at, expires_at)
      VALUES (org, workspace, address, invite_role, actor, token, sent, sent + interval '48 hours') RETURNING * INTO entry;
  ELSE
    IF entry.send_count >= 3 OR entry.sent_at > sent - interval '15 minutes' THEN
      RETURN jsonb_build_object('status', 'limited');
    END IF;
    UPDATE control.invitations SET token_digest = token, sent_at = sent, expires_at = sent + interval '48 hours',
      send_count = send_count + 1, issued_by = actor WHERE id = invite RETURNING * INTO entry;
  END IF;

  INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event, invitation_id, new_role)
    VALUES (actor, request, org, workspace,
      CASE WHEN invite IS NULL THEN 'invitation_created' ELSE 'invitation_resent' END, entry.id, entry.role);
  RETURN jsonb_build_object('status', 'deliver', 'id', entry.id, 'email', entry.email, 'expiresAt', entry.expires_at);
END
$$;

CREATE FUNCTION control.revoke_invitation(digest text, org uuid, workspace uuid, invite uuid, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  entry control.invitations%ROWTYPE;
BEGIN
  PERFORM control.assert_membership_manager(actor, org, workspace, true);
  SELECT * INTO entry FROM control.invitations WHERE id = invite AND organization_id = org
    AND workspace_id IS NOT DISTINCT FROM workspace AND accepted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invitation unavailable' USING ERRCODE = 'P0302'; END IF;
  IF entry.role = 'admin' THEN
    PERFORM control.assert_membership_manager(actor, org, workspace, false, true);
  END IF;
  IF entry.revoked_at IS NULL THEN
    UPDATE control.invitations SET revoked_at = clock_timestamp() WHERE id = invite;
    INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event, invitation_id)
      VALUES (actor, request, org, workspace, 'invitation_revoked', invite);
  END IF;
END
$$;

CREATE FUNCTION control.accept_invitation(digest text, token text, request uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid := control.management_actor(digest, true);
  entry control.invitations%ROWTYPE;
  org uuid;
  address text;
  member control.organization_memberships%ROWTYPE;
BEGIN
  SELECT i.organization_id INTO org FROM control.invitations i WHERE i.token_digest = token;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM control.organizations WHERE id = org AND provisioning_state = 'ready' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Re-read after acquiring the organization lock to observe rotation, removal or another redemption.
  SELECT * INTO entry FROM control.invitations WHERE token_digest = token;
  IF NOT FOUND OR entry.revoked_at IS NOT NULL OR entry.expires_at <= clock_timestamp() THEN RETURN false; END IF;
  SELECT c.verified_email INTO address FROM control.auth_credentials c WHERE c.actor_id = actor FOR SHARE;
  IF address IS DISTINCT FROM entry.email THEN RETURN false; END IF;
  IF entry.accepted_by IS NOT NULL THEN RETURN entry.accepted_by = actor; END IF;

  BEGIN
    IF NOT EXISTS (SELECT 1 FROM control.actors WHERE id = entry.issued_by AND disabled_at IS NULL) THEN RETURN false; END IF;
    PERFORM control.assert_membership_manager(entry.issued_by, org, entry.workspace_id, false, entry.role = 'admin');
  EXCEPTION WHEN SQLSTATE 'P0302' OR SQLSTATE 'P0303' THEN
    RETURN false;
  END;

  SELECT * INTO member FROM control.organization_memberships WHERE organization_id = org AND actor_id = actor;
  IF entry.workspace_id IS NOT NULL AND member.revoked_at IS NOT NULL THEN RETURN false; END IF;
  IF member.actor_id IS NULL OR member.revoked_at IS NOT NULL THEN
    INSERT INTO control.organization_memberships (organization_id, actor_id, role)
      VALUES (org, actor, CASE WHEN entry.workspace_id IS NULL THEN entry.role ELSE 'member' END)
      ON CONFLICT (organization_id, actor_id) DO UPDATE SET role = excluded.role, revoked_at = NULL;
  END IF;
  IF entry.workspace_id IS NOT NULL AND (member.role IS NULL OR member.role = 'member') THEN
    INSERT INTO control.workspace_memberships (organization_id, workspace_id, actor_id, role)
      VALUES (org, entry.workspace_id, actor, entry.role)
      ON CONFLICT (organization_id, workspace_id, actor_id) DO UPDATE SET role = excluded.role, revoked_at = NULL
      WHERE control.workspace_memberships.revoked_at IS NOT NULL;
  END IF;
  UPDATE control.invitations SET accepted_at = clock_timestamp(), accepted_by = actor WHERE id = entry.id;
  INSERT INTO control.tenant_audit_events (actor_id, request_id, organization_id, workspace_id, event, invitation_id, new_role)
    VALUES (actor, request, org, entry.workspace_id, 'invitation_accepted', entry.id, entry.role);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION control.assert_membership_manager(uuid, uuid, uuid, boolean, boolean),
  control.invalidate_membership_invites() FROM PUBLIC;

DO $$
DECLARE
  runtime_role text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
  routines text := 'control.memberships(text, uuid, uuid, uuid), control.change_workspace_membership(text, uuid, uuid, uuid, text, uuid),
    control.list_invitations(text, uuid, uuid, uuid), control.issue_invitation(text, uuid, uuid, uuid, text, text, text, uuid),
    control.revoke_invitation(text, uuid, uuid, uuid, uuid), control.accept_invitation(text, text, uuid)';
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION ' || routines || ' FROM PUBLIC';
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routines, runtime_role);
END
$$;
