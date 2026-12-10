ALTER TABLE control.organizations ADD COLUMN suspended_at timestamptz;
CREATE OR REPLACE FUNCTION control.can_access_workspace(actor uuid, organization uuid, workspace uuid, writable boolean)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM control.workspaces w
    JOIN control.organizations o ON o.id = w.organization_id AND o.provisioning_state = 'ready' AND o.suspended_at IS NULL
    JOIN control.organization_memberships m ON m.organization_id = w.organization_id AND m.actor_id = actor AND m.revoked_at IS NULL
    JOIN control.actors a ON a.id = m.actor_id AND a.disabled_at IS NULL
    LEFT JOIN control.workspace_memberships g ON g.organization_id = w.organization_id
      AND g.workspace_id = w.id AND g.actor_id = m.actor_id AND g.revoked_at IS NULL
    WHERE w.organization_id = organization AND w.id = workspace AND w.provisioning_state = 'ready'
      AND (m.role IN ('owner', 'admin') OR g.role = 'editor' OR (g.role = 'viewer' AND writable IS FALSE))
  )
$$;
CREATE OR REPLACE FUNCTION control.workspace_is_ready(org uuid, workspace uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM control.workspaces w JOIN control.organizations o ON o.id = w.organization_id
    WHERE o.id = org AND w.id = workspace AND o.provisioning_state = 'ready' AND o.suspended_at IS NULL
      AND w.provisioning_state = 'ready')
$$;
CREATE TABLE job_directory.operational_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES control.organizations(id),
  operator_name name NOT NULL, ticket_id uuid NOT NULL, suspended boolean NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE FUNCTION job_directory.suspend_organization(org uuid, suspend boolean, ticket uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF ticket IS NULL OR ticket = '00000000-0000-0000-0000-000000000000'::uuid OR suspend IS NULL THEN
    RAISE EXCEPTION 'Recovery ticket required' USING ERRCODE = '23514';
  END IF;
  UPDATE control.organizations SET suspended_at = CASE WHEN suspend THEN clock_timestamp() END
    WHERE id = org AND (suspended_at IS NOT NULL) IS DISTINCT FROM suspend;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO job_directory.operational_audit (organization_id, operator_name, ticket_id, suspended)
    VALUES (org, session_user, ticket, suspend);
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION job_directory.suspend_organization(uuid, boolean, uuid) FROM PUBLIC;

-- Separate short webhook windows from the identity limiter's 15-minute policy.
-- The same atomic UPSERT technique is reused; webhook ceilings are database-owned.
CREATE TABLE webhook_directory.rate_limits (
  bucket text NOT NULL CHECK (bucket ~ '^(global|synthetic|synthetic:[0-9a-f]{64})$'),
  window_start timestamptz NOT NULL,
  attempts integer NOT NULL CHECK (attempts BETWEEN 1 AND 6001),
  PRIMARY KEY (bucket, window_start)
);
CREATE INDEX webhook_rate_expiry ON webhook_directory.rate_limits (window_start);

CREATE FUNCTION webhook_directory.take_rate(kind text, source text)
RETURNS TABLE (allowed boolean, retry_after integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  boundary timestamptz;
  used integer;
BEGIN
  IF kind IS DISTINCT FROM 'synthetic' OR source IS NULL OR source !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid rate scope' USING ERRCODE = '23514';
  END IF;
  -- All callers lock global, provider, then source in that order. Recompute the
  -- window after taking the global advisory lock, including a boundary wait.
  PERFORM pg_advisory_xact_lock(1835102827, 10);
  boundary := date_bin(interval '1 minute', clock_timestamp(), timestamptz '2000-01-01 00:00+00');
  WITH expired AS (
    SELECT bucket, window_start FROM webhook_directory.rate_limits
    WHERE window_start < boundary - interval '1 minute'
    ORDER BY window_start, bucket LIMIT 500
  ) DELETE FROM webhook_directory.rate_limits r USING expired e
    WHERE r.bucket = e.bucket AND r.window_start = e.window_start;
  retry_after := greatest(1, ceil(extract(epoch FROM boundary + interval '1 minute' - clock_timestamp()))::integer);
  INSERT INTO webhook_directory.rate_limits AS r VALUES ('global', boundary, 1)
    ON CONFLICT (bucket, window_start) DO UPDATE SET attempts = least(r.attempts + 1, 6001)
    RETURNING attempts INTO used;
  IF used > 6000 THEN RETURN QUERY SELECT false, retry_after; RETURN; END IF;
  INSERT INTO webhook_directory.rate_limits AS r VALUES (kind, boundary, 1)
    ON CONFLICT (bucket, window_start) DO UPDATE SET attempts = least(r.attempts + 1, 601)
    RETURNING attempts INTO used;
  IF used > 600 THEN RETURN QUERY SELECT false, retry_after; RETURN; END IF;
  INSERT INTO webhook_directory.rate_limits AS r VALUES (kind || ':' || source, boundary, 1)
    ON CONFLICT (bucket, window_start) DO UPDATE SET attempts = least(r.attempts + 1, 61)
    RETURNING attempts INTO used;
  RETURN QUERY SELECT used <= 60, retry_after;
END
$$;

-- Expiry maintenance is available without a public administrative endpoint.
CREATE FUNCTION job_directory.maintain()
RETURNS TABLE (rate_counters integer, sessions integer, identity_counters integer, proofs integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH wr AS (DELETE FROM webhook_directory.rate_limits WHERE (bucket, window_start) IN (
    SELECT bucket, window_start FROM webhook_directory.rate_limits
    WHERE window_start < statement_timestamp() - interval '2 minutes' LIMIT 500) RETURNING 1),
  s AS (DELETE FROM control.auth_sessions WHERE token_digest IN (
    SELECT token_digest FROM control.auth_sessions WHERE expires_at < statement_timestamp() LIMIT 500) RETURNING 1),
  ar AS (DELETE FROM control.auth_rate_limits WHERE (bucket_key, window_start) IN (
    SELECT bucket_key, window_start FROM control.auth_rate_limits
    WHERE window_start < statement_timestamp() - interval '30 minutes' LIMIT 500) RETURNING 1),
  p AS (DELETE FROM control.auth_action_tokens WHERE (actor_id, purpose) IN (
    SELECT actor_id, purpose FROM control.auth_action_tokens
    WHERE expires_at < statement_timestamp() - interval '7 days' LIMIT 500) RETURNING 1)
  SELECT (SELECT count(*)::integer FROM wr), (SELECT count(*)::integer FROM s),
    (SELECT count(*)::integer FROM ar), (SELECT count(*)::integer FROM p)
$$;

REVOKE ALL ON FUNCTION webhook_directory.take_rate(text, text), job_directory.maintain() FROM PUBLIC;
DO $$
DECLARE
  runtime text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION webhook_directory.take_rate(text, text) TO %I', runtime);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'control_job_worker') THEN
    GRANT EXECUTE ON FUNCTION job_directory.maintain() TO control_job_worker;
  END IF;
END
$$;
