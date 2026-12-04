CREATE TABLE control.auth_action_tokens (
  actor_id uuid NOT NULL REFERENCES control.actors (id),
  purpose text NOT NULL CHECK (purpose IN ('verify-email', 'reset-password')),
  email text NOT NULL,
  token_digest text NOT NULL UNIQUE CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > issued_at),
  consumed_at timestamptz,
  PRIMARY KEY (actor_id, purpose)
);

ALTER TABLE control.auth_audit_events DROP CONSTRAINT auth_audit_events_event_check,
  ADD CHECK (event IN ('registration', 'login', 'login_failed', 'rotation', 'logout', 'logout_all',
    'verification_issued', 'email_verified', 'password_reset_requested', 'password_reset'));

-- The verified address comes from the current session. Recovery requests use an email lookup.
-- Both paths take the existing actor lock before issuing or rotating a token.
CREATE FUNCTION control.auth_issue_action(session_digest text, address text, action text, token text, request uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid;
  issued timestamptz;
  expiry timestamptz;
BEGIN
  IF action = 'verify-email' THEN
    actor := control.management_actor(session_digest, true);
    SELECT c.email INTO address FROM control.auth_credentials c WHERE c.actor_id = actor AND c.verified_email IS NULL;
  ELSIF action = 'reset-password' THEN
    SELECT c.actor_id INTO actor FROM control.auth_credentials c
      JOIN control.actors a ON a.id = c.actor_id AND a.disabled_at IS NULL WHERE c.email = address;
    IF actor IS NOT NULL THEN
      PERFORM 1 FROM control.actors a WHERE a.id = actor AND a.disabled_at IS NULL FOR UPDATE;
      -- Reread the address after waiting for the actor lock.
      IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM control.auth_credentials c WHERE c.actor_id = actor AND c.email = address)
      THEN actor := NULL; END IF;
    END IF;
    INSERT INTO control.auth_audit_events (event, actor_id, request_id)
      VALUES ('password_reset_requested', actor, request);
  ELSE
    RAISE EXCEPTION 'Invalid auth action' USING ERRCODE = '23514';
  END IF;

  IF actor IS NULL OR address IS NULL THEN RETURN NULL; END IF;
  issued := clock_timestamp();
  expiry := issued + CASE WHEN action = 'verify-email' THEN interval '24 hours' ELSE interval '30 minutes' END;
  INSERT INTO control.auth_action_tokens AS t (actor_id, purpose, email, token_digest, issued_at, expires_at)
    VALUES (actor, action, address, token, issued, expiry)
    ON CONFLICT (actor_id, purpose) DO UPDATE
    SET email = excluded.email, token_digest = excluded.token_digest, issued_at = excluded.issued_at,
      expires_at = excluded.expires_at, consumed_at = NULL
    WHERE t.issued_at <= issued - interval '5 minutes';
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF action = 'verify-email' THEN
    INSERT INTO control.auth_audit_events (event, actor_id, request_id) VALUES ('verification_issued', actor, request);
  END IF;
  RETURN jsonb_build_object('email', address, 'expiresAt', expiry);
END
$$;

CREATE FUNCTION control.auth_live_action_actor(token text, action text)
RETURNS uuid LANGUAGE sql SET search_path = pg_catalog AS $$
  SELECT t.actor_id FROM control.auth_action_tokens t
    JOIN control.auth_credentials c ON c.actor_id = t.actor_id AND c.email = t.email
    JOIN control.actors a ON a.id = t.actor_id AND a.disabled_at IS NULL
    WHERE t.token_digest = token AND t.purpose = action AND t.consumed_at IS NULL AND t.expires_at > clock_timestamp()
$$;

-- Avoid expensive password hashing for unusable tokens. Redemption checks again under lock.
CREATE FUNCTION control.auth_can_reset(token text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT control.auth_live_action_actor(token, 'reset-password') IS NOT NULL
$$;

CREATE FUNCTION control.auth_redeem_action(session_digest text, token text, action text, encoded_hash text, request uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid;
  address text;
  audit_event text;
BEGIN
  IF action = 'verify-email' THEN
    actor := control.management_actor(session_digest, true);
  ELSIF action = 'reset-password' THEN
    IF encoded_hash IS NULL OR encoded_hash !~ '^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'Invalid password hash' USING ERRCODE = '23514';
    END IF;
    actor := control.auth_live_action_actor(token, action);
    IF actor IS NULL THEN RETURN false; END IF;
    PERFORM 1 FROM control.actors WHERE id = actor AND disabled_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
  ELSE
    RAISE EXCEPTION 'Invalid auth action' USING ERRCODE = '23514';
  END IF;

  IF control.auth_live_action_actor(token, action) IS DISTINCT FROM actor THEN RETURN false; END IF;
  SELECT t.email INTO address FROM control.auth_action_tokens t WHERE t.token_digest = token;
  IF action = 'verify-email' THEN
    UPDATE control.auth_credentials c SET verified_email = address
      WHERE c.actor_id = actor AND c.email = address AND c.verified_email IS NULL;
    IF NOT FOUND THEN RETURN false; END IF;
    audit_event := 'email_verified';
  ELSE
    UPDATE control.auth_credentials c SET password_hash = encoded_hash WHERE c.actor_id = actor AND c.email = address;
    IF NOT FOUND THEN RETURN false; END IF;
    DELETE FROM control.auth_sessions WHERE actor_id = actor;
    DELETE FROM control.auth_action_tokens WHERE actor_id = actor AND purpose = 'verify-email';
    audit_event := 'password_reset';
  END IF;

  UPDATE control.auth_action_tokens SET consumed_at = clock_timestamp() WHERE token_digest = token;
  INSERT INTO control.auth_audit_events (event, actor_id, request_id) VALUES (audit_event, actor, request);
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION control.auth_live_action_actor(text, text) FROM PUBLIC;

DO $$
DECLARE
  runtime_role text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
  routines text := 'control.auth_issue_action(text, text, text, text, uuid),
    control.auth_can_reset(text), control.auth_redeem_action(text, text, text, text, uuid)';
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION ' || routines || ' FROM PUBLIC';
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routines, runtime_role);
END
$$;
