CREATE TABLE control.auth_credentials (
  actor_id uuid PRIMARY KEY REFERENCES control.actors (id),
  email text NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  password_hash text NOT NULL
);

CREATE TABLE control.auth_sessions (
  token_digest text PRIMARY KEY CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  actor_id uuid NOT NULL REFERENCES control.actors (id),
  expires_at timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL CHECK (expires_at <= absolute_expires_at)
);
CREATE INDEX auth_sessions_actor_idx ON control.auth_sessions (actor_id);
CREATE INDEX auth_sessions_expiry_idx ON control.auth_sessions (expires_at);

CREATE TABLE control.auth_rate_limits (
  bucket_key text NOT NULL CHECK (bucket_key ~ '^[0-9a-f]{64}$'),
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts > 0),
  PRIMARY KEY (bucket_key, window_start)
);
CREATE INDEX auth_rate_limits_expiry_idx ON control.auth_rate_limits (window_start);

CREATE TABLE control.auth_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id uuid REFERENCES control.actors (id),
  request_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('registration', 'login', 'login_failed', 'rotation', 'logout', 'logout_all'))
);

CREATE FUNCTION control.auth_attempt(bucket text, ceiling integer)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO control.auth_rate_limits AS limits (bucket_key, window_start, attempts)
  VALUES (bucket, date_bin(interval '15 minutes', clock_timestamp(), timestamptz '2000-01-01 00:00+00'), 1)
  ON CONFLICT (bucket_key, window_start)
  DO UPDATE SET attempts = least(limits.attempts + 1, 121)
  RETURNING attempts <= ceiling
$$;

CREATE FUNCTION control.auth_register(address text, encoded_hash text, request uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid;
BEGIN
  INSERT INTO control.actors DEFAULT VALUES RETURNING id INTO actor;
  INSERT INTO control.auth_credentials (actor_id, email, password_hash)
    VALUES (actor, address, encoded_hash) ON CONFLICT (email) DO NOTHING;
  IF NOT FOUND THEN
    DELETE FROM control.actors WHERE id = actor;
    actor := NULL;
  END IF;
  INSERT INTO control.auth_audit_events (event, actor_id, request_id) VALUES ('registration', actor, request);
END
$$;

CREATE FUNCTION control.auth_credential(address text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT c.password_hash FROM control.auth_credentials c JOIN control.actors a ON a.id = c.actor_id
  WHERE c.email = address AND a.disabled_at IS NULL
$$;

CREATE FUNCTION control.auth_session_actor(digest text)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.actor_id FROM control.auth_sessions s JOIN control.actors a ON a.id = s.actor_id
  WHERE s.token_digest = digest AND s.expires_at > statement_timestamp() AND a.disabled_at IS NULL
$$;

CREATE FUNCTION control.auth_login(address text, verified_hash text, previous_digest text, new_digest text, request uuid)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid;
  previous_actor uuid;
  issued_at timestamptz;
  expiry timestamptz;
BEGIN
  IF verified_hash IS NOT NULL THEN
    SELECT actor_id INTO actor FROM control.auth_credentials WHERE email = address AND password_hash = verified_hash;
    IF actor IS NOT NULL THEN
      SELECT actor_id INTO previous_actor FROM control.auth_sessions WHERE token_digest = previous_digest;
      -- Serialize session changes per actor. A login switching accounts may lock two actors.
      PERFORM 1 FROM control.actors WHERE id IN (actor, previous_actor) ORDER BY id FOR UPDATE;
    END IF;
  END IF;

  IF actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM control.actors a JOIN control.auth_credentials c ON c.actor_id = a.id
    WHERE a.id = actor AND a.disabled_at IS NULL AND c.email = address AND c.password_hash = verified_hash
  ) THEN
    INSERT INTO control.auth_audit_events (event, request_id) VALUES ('login_failed', request);
    RETURN NULL;
  END IF;

  DELETE FROM control.auth_sessions WHERE token_digest = previous_digest;
  issued_at := clock_timestamp();
  expiry := issued_at + interval '30 minutes';
  INSERT INTO control.auth_sessions (token_digest, actor_id, expires_at, absolute_expires_at)
    VALUES (new_digest, actor, expiry, issued_at + interval '12 hours');
  INSERT INTO control.auth_audit_events (event, actor_id, request_id) VALUES ('login', actor, request);
  RETURN expiry;
END
$$;

CREATE FUNCTION control.auth_change_session(digest text, replacement text, revoke_all boolean, request uuid)
RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  actor uuid;
  expiry timestamptz;
  changed_at timestamptz;
  audit_event text;
BEGIN
  SELECT actor_id INTO actor FROM control.auth_sessions WHERE token_digest = digest;
  IF actor IS NULL THEN RETURN NULL; END IF;
  PERFORM 1 FROM control.actors WHERE id = actor AND disabled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  changed_at := clock_timestamp();
  SELECT least(s.absolute_expires_at, changed_at + interval '30 minutes') INTO expiry
    FROM control.auth_sessions s WHERE s.token_digest = digest AND s.expires_at > changed_at;
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF replacement IS NOT NULL THEN
    UPDATE control.auth_sessions SET token_digest = replacement, expires_at = expiry WHERE token_digest = digest;
    audit_event := 'rotation';
  ELSIF revoke_all THEN
    DELETE FROM control.auth_sessions WHERE actor_id = actor;
    audit_event := 'logout_all';
  ELSE
    DELETE FROM control.auth_sessions WHERE token_digest = digest;
    audit_event := 'logout';
  END IF;
  INSERT INTO control.auth_audit_events (event, actor_id, request_id) VALUES (audit_event, actor, request);
  RETURN expiry;
END
$$;

REVOKE ALL ON FUNCTION control.auth_attempt(text, integer), control.auth_register(text, text, uuid),
  control.auth_credential(text), control.auth_session_actor(text), control.auth_login(text, text, text, text, uuid),
  control.auth_change_session(text, text, boolean, uuid) FROM PUBLIC;

DO $$
DECLARE
  runtime_role text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION control.auth_attempt(text, integer), control.auth_register(text, text, uuid),
    control.auth_credential(text), control.auth_session_actor(text), control.auth_login(text, text, text, text, uuid),
    control.auth_change_session(text, text, boolean, uuid) TO %I', runtime_role);
END
$$;
