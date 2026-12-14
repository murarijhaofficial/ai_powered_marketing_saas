CREATE TABLE control.oauth_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state_digest text NOT NULL UNIQUE CHECK (state_digest ~ '^[0-9a-f]{64}$'),
  session_binding bytea NOT NULL CHECK (octet_length(session_binding) = 32),
  actor_id uuid NOT NULL REFERENCES control.actors (id),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  routing_version integer NOT NULL CHECK (routing_version > 0),
  provider text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_-]{0,63}$'),
  issuer text COLLATE "C" NOT NULL CHECK (length(issuer) BETWEEN 1 AND 2048),
  redirect_uri text COLLATE "C" NOT NULL CHECK (length(redirect_uri) BETWEEN 1 AND 2048),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'cancelled', 'completed', 'failed')),
  verifier_envelope bytea,
  CHECK ((status = 'pending' AND octet_length(verifier_envelope) = 61 AND verifier_envelope IS NOT NULL)
    OR (status <> 'pending' AND verifier_envelope IS NULL)),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES control.workspaces (organization_id, id)
);
CREATE INDEX oauth_transactions_expiry_idx ON control.oauth_transactions (expires_at);

CREATE TABLE control.oauth_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  request_id uuid NOT NULL,
  intent_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  provider text NOT NULL,
  transition text NOT NULL CHECK (transition IN ('started', 'claimed', 'cancelled', 'completed', 'failed'))
);

ALTER TABLE control.oauth_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE control.oauth_transactions FORCE ROW LEVEL SECURITY;
ALTER TABLE control.oauth_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE control.oauth_audit_events FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  EXECUTE format('CREATE POLICY oauth_owner ON control.oauth_transactions TO %I USING (true)', current_user);
  EXECUTE format('CREATE POLICY oauth_owner ON control.oauth_audit_events TO %I USING (true)', current_user);
END
$$;

-- Hold the live authorization rows until the transition commits. The actor is
-- locked first, as in the session rotation, logout and membership routines.
CREATE FUNCTION control.oauth_scope(digest text, org uuid, workspace uuid)
RETURNS TABLE (actor_id uuid, routing_version integer, session_expiry timestamptz)
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actor uuid;
  expiry timestamptz;
  route integer;
BEGIN
  SELECT s.actor_id INTO actor FROM control.auth_sessions s WHERE s.token_digest = digest;
  PERFORM 1 FROM control.actors a WHERE a.id = actor AND a.disabled_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT s.expires_at INTO expiry FROM control.auth_sessions s
    WHERE s.token_digest = digest AND s.actor_id = actor FOR SHARE;
  IF NOT FOUND OR expiry <= clock_timestamp() THEN RETURN; END IF;
  PERFORM 1 FROM control.organizations o WHERE o.id = org AND o.provisioning_state = 'ready' FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM control.workspaces w
    WHERE w.organization_id = org AND w.id = workspace AND w.provisioning_state = 'ready' FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM control.organization_memberships m
    WHERE m.organization_id = org AND m.actor_id = actor AND m.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM control.workspace_memberships m
    WHERE m.organization_id = org AND m.workspace_id = workspace AND m.actor_id = actor FOR SHARE;
  IF NOT control.can_access_workspace(actor, org, workspace, true) THEN RETURN; END IF;
  SELECT a.routing_version INTO route FROM control.organization_shards a
    JOIN control.shards s ON s.id = a.shard_id
    WHERE a.organization_id = org AND a.status = 'active' AND s.lifecycle IN ('active', 'draining') FOR SHARE OF a, s;
  IF FOUND AND expiry > clock_timestamp() THEN RETURN QUERY SELECT actor, route, expiry; END IF;
END
$$;

CREATE FUNCTION control.oauth_start(digest text, org uuid, workspace uuid, provider_key text,
  expected_issuer text, callback_uri text, state_hash text, envelope bytea, request uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  scope record;
  intent uuid;
BEGIN
  SELECT * INTO scope FROM control.oauth_scope(digest, org, workspace);
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO control.oauth_transactions (state_digest, session_binding, actor_id, organization_id, workspace_id,
    routing_version, provider, issuer, redirect_uri, expires_at, verifier_envelope)
  VALUES (state_hash, sha256(convert_to('oauth-session:' || digest, 'UTF8')), scope.actor_id, org, workspace,
    scope.routing_version, provider_key, expected_issuer, callback_uri,
    least(scope.session_expiry, clock_timestamp() + interval '5 minutes'), envelope)
  RETURNING id INTO intent;
  INSERT INTO control.oauth_audit_events (request_id, intent_id, actor_id, organization_id, workspace_id, provider, transition)
    VALUES (request, intent, scope.actor_id, org, workspace, provider_key, 'started');
  RETURN intent;
END
$$;

CREATE FUNCTION control.oauth_transition(digest text, org uuid, workspace uuid, provider_key text,
  expected_issuer text, callback_uri text, state_hash text, intent uuid, next_status text, request uuid)
RETURNS TABLE (id uuid, envelope bytea, remaining_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  tx control.oauth_transactions%ROWTYPE;
  scope record;
  previous_status text;
  checked_at timestamptz;
BEGIN
  IF next_status IN ('claimed', 'cancelled') AND state_hash IS NOT NULL AND intent IS NULL THEN
    previous_status := 'pending';
  ELSIF next_status IN ('completed', 'failed') AND intent IS NOT NULL AND state_hash IS NULL THEN
    previous_status := 'claimed';
  ELSE
    RETURN;
  END IF;
  SELECT t.* INTO tx FROM control.oauth_transactions t
    WHERE (t.state_digest = state_hash OR t.id = intent)
      AND t.status = previous_status AND t.expires_at > clock_timestamp()
      AND t.organization_id = org AND t.workspace_id = workspace AND t.provider = provider_key
      AND t.issuer = expected_issuer AND t.redirect_uri = callback_uri
      AND t.session_binding = sha256(convert_to('oauth-session:' || digest, 'UTF8'))
    FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO scope FROM control.oauth_scope(digest, org, workspace);
  IF NOT FOUND OR scope.actor_id <> tx.actor_id OR scope.routing_version <> tx.routing_version THEN RETURN; END IF;
  checked_at := clock_timestamp();
  IF least(tx.expires_at, scope.session_expiry) <= checked_at THEN RETURN; END IF;
  UPDATE control.oauth_transactions t SET status = next_status, verifier_envelope = NULL WHERE t.id = tx.id;
  INSERT INTO control.oauth_audit_events (request_id, intent_id, actor_id, organization_id, workspace_id, provider, transition)
    VALUES (request, tx.id, tx.actor_id, org, workspace, provider_key, next_status);
  RETURN QUERY SELECT tx.id, CASE WHEN next_status = 'claimed' THEN tx.verifier_envelope END,
    (extract(epoch FROM least(tx.expires_at, scope.session_expiry) - checked_at) * 1000)::double precision;
END
$$;

REVOKE ALL ON control.oauth_transactions, control.oauth_audit_events FROM PUBLIC;
REVOKE ALL ON FUNCTION control.oauth_scope(text, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  runtime_role text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
  routines text := 'control.oauth_start(text, uuid, uuid, text, text, text, text, bytea, uuid),
    control.oauth_transition(text, uuid, uuid, text, text, text, text, uuid, text, uuid)';
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION ' || routines || ' FROM PUBLIC';
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routines, runtime_role);
END
$$;
