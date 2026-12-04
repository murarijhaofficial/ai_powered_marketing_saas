CREATE TABLE control.actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disabled_at timestamptz
);

CREATE TABLE control.organization_memberships (
  organization_id uuid NOT NULL REFERENCES control.organizations (id),
  actor_id uuid NOT NULL REFERENCES control.actors (id),
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  revoked_at timestamptz,
  PRIMARY KEY (organization_id, actor_id)
);

CREATE TABLE control.workspace_memberships (
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  revoked_at timestamptz,
  PRIMARY KEY (organization_id, workspace_id, actor_id),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES control.workspaces (organization_id, id),
  FOREIGN KEY (organization_id, actor_id) REFERENCES control.organization_memberships (organization_id, actor_id)
);

CREATE FUNCTION control.can_access_workspace(actor uuid, organization uuid, workspace uuid, writable boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1
    FROM control.workspaces w
    JOIN control.organization_memberships m ON m.organization_id = w.organization_id
      AND m.actor_id = actor AND m.revoked_at IS NULL
    JOIN control.actors a ON a.id = m.actor_id AND a.disabled_at IS NULL
    LEFT JOIN control.workspace_memberships g ON g.organization_id = w.organization_id
      AND g.workspace_id = w.id AND g.actor_id = m.actor_id AND g.revoked_at IS NULL
    WHERE w.organization_id = organization AND w.id = workspace
      AND (m.role IN ('owner', 'admin') OR g.role = 'editor' OR (g.role = 'viewer' AND writable IS FALSE))
  )
$$;

REVOKE ALL ON FUNCTION control.can_access_workspace(uuid, uuid, uuid, boolean) FROM PUBLIC;

DO $$
BEGIN
  IF current_user = 'control_migrator' THEN
    GRANT EXECUTE ON FUNCTION control.can_access_workspace(uuid, uuid, uuid, boolean) TO control_runtime;
  ELSE
    GRANT EXECUTE ON FUNCTION control.can_access_workspace(uuid, uuid, uuid, boolean) TO marketing_directory_runtime;
  END IF;
END
$$;
