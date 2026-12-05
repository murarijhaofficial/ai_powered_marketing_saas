CREATE SCHEMA tenant_outbox;
REVOKE ALL ON SCHEMA tenant_outbox FROM PUBLIC;

CREATE TABLE tenant_outbox.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  routing_version integer NOT NULL CHECK (routing_version > 0),
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  schema_version integer NOT NULL CHECK (schema_version BETWEEN 1 AND 1000),
  aggregate_type text NOT NULL CHECK (aggregate_type = 'workspace'),
  aggregate_id uuid NOT NULL CHECK (aggregate_id = workspace_id),
  idempotency_key uuid NOT NULL,
  correlation_id uuid NOT NULL,
  causation_id uuid,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND octet_length(payload::text) <= 4096),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  scheduled_at timestamptz CHECK (isfinite(scheduled_at)),
  available_at timestamptz NOT NULL CHECK (isfinite(available_at)),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dispatched', 'failed', 'dead_lettered')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 8),
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= attempts),
  duplicate_count bigint NOT NULL DEFAULT 0 CHECK (duplicate_count >= 0),
  completed_at timestamptz,
  job_id uuid,
  failure_code text CHECK (failure_code IN ('invalid_event', 'permission_revoked', 'route_unavailable',
    'dispatch_error', 'job_key_conflict')),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES tenant.workspaces (organization_id, id),
  UNIQUE (organization_id, workspace_id, event_type, idempotency_key),
  CHECK ((status = 'pending') = (completed_at IS NULL)),
  CHECK ((status = 'dispatched') = (job_id IS NOT NULL)),
  CHECK ((status IN ('failed', 'dead_lettered') OR (status = 'pending' AND attempts > 0)) = (failure_code IS NOT NULL)),
  CHECK (status <> 'pending' OR attempts < 8),
  CHECK (status = 'pending' OR attempts > 0),
  CHECK (status <> 'dead_lettered' OR attempts = 8)
);

CREATE INDEX outbox_due ON tenant_outbox.events (available_at, created_at, id) WHERE status = 'pending';
CREATE INDEX outbox_retention ON tenant_outbox.events (completed_at, id) WHERE completed_at IS NOT NULL;

CREATE TABLE tenant_outbox.replay_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  operator_name name NOT NULL,
  ticket_id uuid NOT NULL,
  previous_failure text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (event_id, ticket_id)
);
CREATE INDEX replay_audit_retention ON tenant_outbox.replay_audit (recorded_at, id);

CREATE FUNCTION tenant_outbox.record(actor uuid, shard uuid, epoch integer, kind text, version integer, body jsonb,
  dedupe uuid, correlation uuid, causation uuid, scheduled timestamptz)
RETURNS TABLE (id uuid, inserted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  event_id uuid;
BEGIN
  IF org IS NULL OR workspace IS NULL OR NOT tenant.route_matches(shard, epoch, true) THEN
    RAISE EXCEPTION 'Event scope unavailable' USING ERRCODE = '42501';
  END IF;
  IF kind IS DISTINCT FROM 'workspace.settings.removed' OR version IS DISTINCT FROM 1
    OR body IS DISTINCT FROM '{}'::jsonb OR (scheduled IS NOT NULL AND NOT isfinite(scheduled)) THEN
    RAISE EXCEPTION 'Invalid event' USING ERRCODE = '23514';
  END IF;
  INSERT INTO tenant_outbox.events AS e (organization_id, workspace_id, actor_id, routing_version, event_type,
    schema_version, aggregate_type, aggregate_id, payload, idempotency_key, correlation_id, causation_id, scheduled_at, available_at)
  VALUES (org, workspace, actor, epoch, kind, version, 'workspace', workspace, body, dedupe, correlation, causation,
    scheduled, coalesce(scheduled, clock_timestamp()))
  ON CONFLICT (organization_id, workspace_id, event_type, idempotency_key) DO NOTHING
  RETURNING e.id INTO event_id;
  IF FOUND THEN
    RETURN QUERY SELECT event_id, true;
    RETURN;
  END IF;
  UPDATE tenant_outbox.events e SET duplicate_count = duplicate_count + 1
  WHERE e.organization_id = org AND e.workspace_id = workspace AND e.event_type = kind AND e.idempotency_key = dedupe
    AND e.actor_id = actor AND e.schema_version = version AND e.payload = body
    AND e.causation_id IS NOT DISTINCT FROM causation AND e.scheduled_at IS NOT DISTINCT FROM scheduled
  RETURNING e.id INTO event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Event key conflict' USING ERRCODE = 'P0304'; END IF;
  RETURN QUERY SELECT event_id, false;
END
$$;

-- Polling provides a snapshot for control authorization. The mutation below
-- claims the exact revision under a short transaction lock.
CREATE FUNCTION tenant_outbox.due(batch_size integer)
RETURNS TABLE ("id" uuid, "organizationId" uuid, "workspaceId" uuid, "actorId" uuid, "routingVersion" integer,
  "type" text, "version" integer, "payload" jsonb, "revision" integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT id, organization_id, workspace_id, actor_id, routing_version, event_type, schema_version, payload, revision
  FROM tenant_outbox.events
  WHERE status = 'pending' AND available_at <= statement_timestamp()
  ORDER BY available_at, created_at, id LIMIT least(greatest(batch_size, 0), 25)
$$;

CREATE FUNCTION tenant_outbox.resolve(event uuid, expected_revision integer, shard uuid, decision text,
  base_ms integer, cap_ms integer)
RETURNS TABLE (status text, attempt integer, latency_ms double precision)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  entry tenant_outbox.events%ROWTYPE;
  target_job uuid;
  reason text;
  next_status text;
  next_attempt integer;
  resolved_at timestamptz;
BEGIN
  IF decision IS NULL OR decision NOT IN ('dispatch', 'invalid', 'denied', 'unavailable', 'retry')
    OR NOT tenant_jobs.identity_matches(shard) THEN
    RAISE EXCEPTION 'Invalid event resolution' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO entry FROM tenant_outbox.events e
  WHERE e.id = event AND e.status = 'pending' AND e.revision = expected_revision AND e.available_at <= clock_timestamp()
  FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  IF decision = 'invalid' OR entry.event_type <> 'workspace.settings.removed' OR entry.schema_version <> 1 OR entry.payload <> '{}'::jsonb THEN
    reason := 'invalid_event';
  ELSIF decision = 'denied' THEN
    reason := 'permission_revoked';
  ELSIF decision = 'unavailable' THEN
    reason := 'route_unavailable';
  ELSIF decision = 'retry' THEN
    reason := 'dispatch_error';
  ELSE
    PERFORM set_config('app.organization_id', entry.organization_id::text, true),
      set_config('app.workspace_id', entry.workspace_id::text, true);
    IF NOT tenant.route_matches(shard, entry.routing_version, true) THEN
      reason := 'route_unavailable';
    ELSE
      BEGIN
        -- The event ID is stable across retries. The queue adds organization,
        -- workspace and target job type to its idempotency scope.
        target_job := tenant_jobs.enqueue(entry.actor_id, shard, entry.routing_version, 'internal.probe', 1,
          '{"result":"success","delayMs":0}'::jsonb, entry.id, entry.correlation_id, 0::smallint, NULL, 5);
      EXCEPTION WHEN SQLSTATE 'P0304' THEN
        reason := 'job_key_conflict';
      END;
    END IF;
  END IF;
  next_attempt := entry.attempts + 1;
  next_status := CASE WHEN target_job IS NOT NULL THEN 'dispatched'
    WHEN reason IN ('invalid_event', 'permission_revoked', 'job_key_conflict') THEN 'failed'
    WHEN next_attempt = 8 THEN 'dead_lettered' ELSE 'pending' END;
  resolved_at := clock_timestamp();
  UPDATE tenant_outbox.events e SET status = next_status, attempts = next_attempt, revision = entry.revision + 1,
    available_at = CASE WHEN next_status = 'pending'
      THEN resolved_at + tenant_jobs.backoff(next_attempt, base_ms, cap_ms) ELSE entry.available_at END,
    job_id = target_job, failure_code = reason,
    completed_at = CASE WHEN next_status <> 'pending' THEN resolved_at END
  WHERE e.id = event;
  RETURN QUERY SELECT next_status, next_attempt, (extract(epoch FROM resolved_at - entry.created_at) * 1000)::float8;
END
$$;

CREATE FUNCTION tenant_outbox.metrics()
RETURNS TABLE (pending bigint, oldest_pending_ms double precision, dispatchable bigint, dead_lettered bigint,
  duplicates bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT count(*) FILTER (WHERE status = 'pending'),
    coalesce(extract(epoch FROM (statement_timestamp() - min(created_at) FILTER (WHERE status = 'pending'))) * 1000, 0)::float8,
    count(*) FILTER (WHERE status = 'pending' AND available_at <= statement_timestamp()),
    count(*) FILTER (WHERE status = 'dead_lettered'), coalesce(sum(duplicate_count), 0)::bigint
  FROM tenant_outbox.events
$$;

CREATE FUNCTION tenant_outbox.prune()
RETURNS TABLE (events integer, audit integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH expired AS (
    SELECT id FROM tenant_outbox.events WHERE completed_at < statement_timestamp() - interval '30 days'
    ORDER BY completed_at, id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM tenant_outbox.events e USING expired WHERE e.id = expired.id RETURNING e.id
  ), old_audit AS (
    SELECT id FROM tenant_outbox.replay_audit WHERE recorded_at < statement_timestamp() - interval '90 days'
    ORDER BY recorded_at, id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed_audit AS (
    DELETE FROM tenant_outbox.replay_audit a USING old_audit WHERE a.id = old_audit.id RETURNING a.id
  )
  SELECT (SELECT count(*)::integer FROM removed), (SELECT count(*)::integer FROM removed_audit)
$$;

-- Only the schema owner can replay. A previous successful dispatch can never be replayed.
CREATE FUNCTION tenant_outbox.replay(event uuid, ticket uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  entry tenant_outbox.events%ROWTYPE;
BEGIN
  SELECT * INTO entry FROM tenant_outbox.events e WHERE e.id = event AND e.status = 'dead_lettered'
    AND e.completed_at >= clock_timestamp() - interval '30 days' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO tenant_outbox.replay_audit (event_id, organization_id, workspace_id, operator_name, ticket_id, previous_failure)
  VALUES (entry.id, entry.organization_id, entry.workspace_id, session_user, ticket, entry.failure_code)
  ON CONFLICT (event_id, ticket_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE tenant_outbox.events SET status = 'pending', attempts = 0, revision = entry.revision + 1,
    failure_code = NULL, completed_at = NULL, available_at = clock_timestamp() WHERE id = event;
  RETURN true;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA tenant_outbox FROM PUBLIC;
DO $$
DECLARE
  producer text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA tenant_outbox TO %I', producer);
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant_outbox.record(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, uuid, timestamptz) TO %I', producer);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shard_job_worker') THEN
    GRANT USAGE ON SCHEMA tenant_outbox TO shard_job_worker;
    GRANT EXECUTE ON FUNCTION tenant_outbox.due(integer), tenant_outbox.resolve(uuid, integer, uuid, text, integer, integer),
      tenant_outbox.metrics(), tenant_outbox.prune() TO shard_job_worker;
  END IF;
END
$$;
