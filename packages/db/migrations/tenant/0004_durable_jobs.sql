CREATE SCHEMA tenant_jobs;
REVOKE ALL ON SCHEMA tenant_jobs FROM PUBLIC;

CREATE TABLE tenant_jobs.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  routing_version integer NOT NULL CHECK (routing_version > 0),
  job_type text NOT NULL CHECK (job_type ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  payload_version integer NOT NULL CHECK (payload_version BETWEEN 1 AND 1000),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 4096),
  idempotency_key uuid NOT NULL,
  correlation_id uuid NOT NULL,
  priority smallint NOT NULL CHECK (priority BETWEEN 0 AND 9),
  scheduled_at timestamptz,
  run_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'retrying', 'succeeded', 'failed', 'cancelled', 'dead_lettered')),
  worker_id text CHECK (worker_id ~ '^[a-zA-Z0-9_-]{1,64}$'),
  lease_token uuid,
  lease_expires_at timestamptz,
  lease_deadline timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  failure_code text CHECK (failure_code IN ('invalid_job', 'permission_revoked', 'route_unavailable',
    'handler_failed', 'handler_error', 'timeout', 'lease_expired')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  FOREIGN KEY (organization_id, workspace_id) REFERENCES tenant.workspaces (organization_id, id),
  UNIQUE (organization_id, workspace_id, job_type, idempotency_key),
  CHECK (attempts BETWEEN 0 AND max_attempts),
  CHECK ((status IN ('succeeded', 'failed', 'cancelled', 'dead_lettered')) = (completed_at IS NOT NULL)),
  CHECK (status NOT IN ('queued', 'retrying') OR attempts < max_attempts),
  CHECK (status <> 'queued' OR attempts = 0),
  CHECK (status <> 'dead_lettered' OR attempts = max_attempts),
  CHECK ((status IN ('retrying', 'failed', 'dead_lettered')) = (failure_code IS NOT NULL) OR status = 'running'),
  CHECK (CASE WHEN status = 'running' THEN attempts > 0 AND worker_id IS NOT NULL AND lease_token IS NOT NULL
    AND lease_expires_at IS NOT NULL AND lease_deadline IS NOT NULL AND lease_expires_at <= lease_deadline
    ELSE worker_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL AND lease_deadline IS NULL AND NOT cancel_requested END)
);

CREATE INDEX jobs_due ON tenant_jobs.jobs (run_at, priority DESC, id) WHERE status IN ('queued', 'retrying');
CREATE INDEX jobs_expired ON tenant_jobs.jobs (lease_expires_at, id) WHERE status = 'running';
CREATE INDEX jobs_retention ON tenant_jobs.jobs (completed_at, id) WHERE completed_at IS NOT NULL;

-- Only the migration owner touches the operational table. Scoped producers and
-- the queue worker use separate routines and receive no table grants.
CREATE FUNCTION tenant_jobs.enqueue(actor uuid, shard uuid, epoch integer, kind text, version integer, body jsonb,
  dedupe uuid, correlation uuid, rank smallint, scheduled timestamptz, maximum integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  result uuid;
BEGIN
  IF org IS NULL OR workspace IS NULL OR NOT tenant.route_matches(shard, epoch, true) THEN
    RAISE EXCEPTION 'Job scope unavailable' USING ERRCODE = '42501';
  END IF;
  INSERT INTO tenant_jobs.jobs AS j (organization_id, workspace_id, actor_id, routing_version, job_type, payload_version,
    payload, idempotency_key, correlation_id, priority, scheduled_at, run_at, max_attempts)
  VALUES (org, workspace, actor, epoch, kind, version, body, dedupe, correlation, rank, scheduled,
    coalesce(scheduled, clock_timestamp()), maximum)
  ON CONFLICT (organization_id, workspace_id, job_type, idempotency_key) DO UPDATE SET id = j.id
    WHERE j.actor_id = excluded.actor_id AND j.payload_version = excluded.payload_version AND j.payload = excluded.payload
      AND j.priority = excluded.priority AND j.scheduled_at IS NOT DISTINCT FROM excluded.scheduled_at
      AND j.max_attempts = excluded.max_attempts
  RETURNING id INTO result;
  IF result IS NULL THEN RAISE EXCEPTION 'Job key conflict' USING ERRCODE = 'P0304'; END IF;
  RETURN result;
END
$$;

CREATE FUNCTION tenant_jobs.cancel(job uuid, shard uuid, epoch integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
BEGIN
  IF org IS NULL OR workspace IS NULL OR NOT tenant.route_matches(shard, epoch, true) THEN
    RAISE EXCEPTION 'Job scope unavailable' USING ERRCODE = '42501';
  END IF;
  UPDATE tenant_jobs.jobs SET status = CASE WHEN status = 'running' THEN status ELSE 'cancelled' END,
    cancel_requested = status = 'running', updated_at = clock_timestamp(),
    failure_code = CASE WHEN status = 'running' THEN failure_code ELSE NULL END,
    completed_at = CASE WHEN status = 'running' THEN NULL ELSE clock_timestamp() END
  WHERE id = job AND organization_id = org AND workspace_id = workspace
    AND status IN ('queued', 'retrying', 'running');
  RETURN FOUND;
END
$$;

CREATE FUNCTION tenant_jobs.identity_matches(expected uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT NOT pg_is_in_recovery() AND current_setting('transaction_read_only') = 'off'
    AND EXISTS (SELECT 1 FROM tenant.shard_identity WHERE singleton AND shard_id = expected)
$$;

CREATE FUNCTION tenant_jobs.claim(worker text, lease_ms integer, timeout_ms integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH candidate AS (
    SELECT id FROM tenant_jobs.jobs
    WHERE status IN ('queued', 'retrying') AND run_at <= statement_timestamp()
      AND worker ~ '^[a-zA-Z0-9_-]{1,64}$' AND lease_ms BETWEEN 1000 AND 600000 AND timeout_ms BETWEEN 100 AND 900000
    ORDER BY priority DESC, run_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE tenant_jobs.jobs j
    SET status = 'running', attempts = attempts + 1, worker_id = worker, lease_token = gen_random_uuid(),
      lease_expires_at = statement_timestamp() + lease_ms * interval '1 millisecond',
      lease_deadline = statement_timestamp() + (timeout_ms + lease_ms) * interval '1 millisecond', updated_at = clock_timestamp()
    FROM candidate WHERE j.id = candidate.id RETURNING j.*
  )
  SELECT jsonb_build_object('id', j.id, 'organizationId', j.organization_id, 'workspaceId', j.workspace_id, 'actorId', j.actor_id,
    'routingVersion', j.routing_version, 'type', j.job_type, 'version', j.payload_version, 'payload', j.payload,
    'idempotencyKey', j.idempotency_key, 'correlationId', j.correlation_id, 'attempt', j.attempts, 'leaseToken', j.lease_token,
    'routeEnabled', EXISTS (SELECT 1 FROM tenant.organization_routes r
      WHERE r.organization_id = j.organization_id AND r.enabled AND r.routing_version = j.routing_version))
  FROM claimed j
$$;

CREATE FUNCTION tenant_jobs.renew(job uuid, token uuid, worker text, lease_ms integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  entry tenant_jobs.jobs%ROWTYPE;
  renewed_at timestamptz;
BEGIN
  IF lease_ms IS NULL OR lease_ms NOT BETWEEN 1000 AND 600000 THEN RETURN false; END IF;
  SELECT * INTO entry FROM tenant_jobs.jobs
    WHERE id = job AND status = 'running' AND lease_token = token AND worker_id = worker AND NOT cancel_requested
    FOR UPDATE;
  IF NOT FOUND OR entry.lease_expires_at <= clock_timestamp() THEN RETURN false; END IF;
  PERFORM 1 FROM tenant.organization_routes r
    WHERE r.organization_id = entry.organization_id AND r.enabled AND r.routing_version = entry.routing_version FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  renewed_at := clock_timestamp();
  IF entry.lease_expires_at <= renewed_at THEN RETURN false; END IF;
  UPDATE tenant_jobs.jobs SET lease_expires_at = least(lease_deadline, renewed_at + lease_ms * interval '1 millisecond'),
    updated_at = renewed_at WHERE id = job;
  RETURN true;
END
$$;

CREATE FUNCTION tenant_jobs.backoff(attempt integer, base_ms integer, cap_ms integer)
RETURNS interval LANGUAGE sql VOLATILE SET search_path = pg_catalog AS $$
  SELECT least(greatest(cap_ms, 100), 3600000,
    greatest(base_ms, 100) * power(2::numeric, least(greatest(attempt - 1, 0), 19)))
    * (0.5 + random() * 0.5) * interval '1 millisecond'
$$;

-- Both completion and recovery use the same transition rules. A result can
-- settle a live lease only. Recovery locks expired rows and changes their token.
CREATE FUNCTION tenant_jobs.settle(job uuid, token uuid, worker text, outcome text, reason text, base_ms integer, cap_ms integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  entry tenant_jobs.jobs%ROWTYPE;
  next_status text;
  settled_at timestamptz;
BEGIN
  IF outcome IS NULL OR outcome NOT IN ('success', 'permanent', 'retry', 'expired')
    OR (outcome IN ('retry', 'permanent') AND reason IS NULL) THEN
    RAISE EXCEPTION 'Invalid job outcome' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO entry FROM tenant_jobs.jobs WHERE id = job AND status = 'running' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  settled_at := clock_timestamp();
  IF outcome = 'expired' THEN
    IF entry.lease_expires_at > settled_at THEN RETURN NULL; END IF;
  ELSIF entry.lease_token IS DISTINCT FROM token OR entry.worker_id IS DISTINCT FROM worker
      OR entry.lease_expires_at <= settled_at THEN RETURN NULL;
  END IF;
  IF outcome = 'success' AND NOT entry.cancel_requested THEN
    PERFORM 1 FROM tenant.organization_routes r
      WHERE r.organization_id = entry.organization_id AND r.enabled AND r.routing_version = entry.routing_version FOR SHARE;
    IF NOT FOUND THEN
      outcome := 'retry';
      reason := 'route_unavailable';
    END IF;
    settled_at := clock_timestamp();
    IF entry.lease_expires_at <= settled_at THEN RETURN NULL; END IF;
  END IF;
  next_status := CASE WHEN entry.cancel_requested THEN 'cancelled' WHEN outcome = 'success' THEN 'succeeded'
    WHEN outcome = 'permanent' THEN 'failed' WHEN entry.attempts = entry.max_attempts THEN 'dead_lettered' ELSE 'retrying' END;
  UPDATE tenant_jobs.jobs SET status = next_status,
    run_at = CASE WHEN next_status = 'retrying' THEN settled_at + tenant_jobs.backoff(entry.attempts, base_ms, cap_ms) ELSE run_at END,
    worker_id = NULL, lease_token = NULL, lease_expires_at = NULL, lease_deadline = NULL, cancel_requested = false,
    failure_code = CASE WHEN next_status IN ('cancelled', 'succeeded') THEN NULL WHEN outcome = 'expired' THEN 'lease_expired' ELSE reason END,
    updated_at = settled_at, completed_at = CASE WHEN next_status = 'retrying' THEN NULL ELSE settled_at END
  WHERE id = job;
  RETURN next_status;
END
$$;

CREATE FUNCTION tenant_jobs.finish(job uuid, token uuid, worker text, outcome text, reason text, base_ms integer, cap_ms integer)
RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN outcome IN ('success', 'permanent', 'retry')
    THEN tenant_jobs.settle(job, token, worker, outcome, reason, base_ms, cap_ms) END
$$;

CREATE FUNCTION tenant_jobs.recover(base_ms integer, cap_ms integer)
RETURNS TABLE (status text, total integer) LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH expired AS (
    SELECT id FROM tenant_jobs.jobs WHERE status = 'running' AND lease_expires_at <= statement_timestamp()
    ORDER BY lease_expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
  ), recovered AS MATERIALIZED (
    SELECT tenant_jobs.settle(id, NULL, NULL, 'expired', 'lease_expired', base_ms, cap_ms) AS status FROM expired
  )
  SELECT status, count(*)::integer FROM recovered WHERE status IS NOT NULL GROUP BY status
$$;

CREATE FUNCTION tenant_jobs.metrics()
RETURNS TABLE (pending integer, oldest_pending_ms double precision, dead_lettered integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT count(*) FILTER (WHERE status IN ('queued', 'retrying'))::integer,
    coalesce(extract(epoch FROM (statement_timestamp() - min(created_at) FILTER (WHERE status IN ('queued', 'retrying')))) * 1000, 0)::float8,
    count(*) FILTER (WHERE status = 'dead_lettered')::integer
  FROM tenant_jobs.jobs WHERE status IN ('queued', 'retrying', 'dead_lettered')
$$;

CREATE FUNCTION tenant_jobs.prune()
RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH retained AS (
    SELECT id FROM tenant_jobs.jobs WHERE completed_at < statement_timestamp() - interval '7 days'
      AND (status <> 'dead_lettered' OR completed_at < statement_timestamp() - interval '30 days')
    ORDER BY completed_at, id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM tenant_jobs.jobs j USING retained WHERE j.id = retained.id RETURNING j.id
  ) SELECT count(*)::integer FROM removed
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA tenant_jobs FROM PUBLIC;
DO $$
DECLARE
  producer text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA tenant_jobs TO %I', producer);
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant_jobs.enqueue(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer), tenant_jobs.cancel(uuid, uuid, integer) TO %I', producer);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shard_job_worker') THEN
    GRANT USAGE ON SCHEMA tenant_jobs, tenant_meta TO shard_job_worker;
    GRANT SELECT (version) ON tenant_meta.migration_history TO shard_job_worker;
    GRANT EXECUTE ON FUNCTION tenant_jobs.identity_matches(uuid), tenant_jobs.claim(text, integer, integer),
      tenant_jobs.renew(uuid, uuid, text, integer), tenant_jobs.finish(uuid, uuid, text, text, text, integer, integer),
      tenant_jobs.recover(integer, integer), tenant_jobs.metrics(), tenant_jobs.prune() TO shard_job_worker;
  END IF;
END
$$;
