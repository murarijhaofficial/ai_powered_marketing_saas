CREATE SCHEMA tenant_webhooks;
REVOKE ALL ON SCHEMA tenant_webhooks FROM PUBLIC;

CREATE TABLE tenant_webhooks.receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider = 'synthetic'),
  account_ref text NOT NULL CHECK (account_ref ~ '^[A-Za-z0-9_-]{1,80}$'),
  resource_ref text NOT NULL CHECK (resource_ref ~ '^[A-Za-z0-9_-]{1,80}$'),
  provider_event_id text NOT NULL CHECK (provider_event_id ~ '^[A-Za-z0-9_-]{1,80}$'),
  event_type text NOT NULL CHECK (event_type = 'synthetic.probe'),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending', 'queued', 'running', 'retrying', 'succeeded', 'failed', 'cancelled', 'dead_lettered')),
  correlation_id uuid NOT NULL,
  failure_code text,
  expires_at timestamptz,
  FOREIGN KEY (organization_id, workspace_id) REFERENCES tenant.workspaces (organization_id, id),
  UNIQUE (organization_id, workspace_id, provider, account_ref, resource_ref, provider_event_id),
  CHECK ((expires_at IS NOT NULL) = (status IN ('succeeded', 'failed', 'cancelled', 'dead_lettered')))
);
CREATE INDEX webhook_receipt_expiry ON tenant_webhooks.receipts (expires_at, id) WHERE expires_at IS NOT NULL;
CREATE INDEX webhook_receipt_pending ON tenant_webhooks.receipts (received_at) WHERE expires_at IS NULL;

CREATE FUNCTION tenant_webhooks.accept(actor uuid, shard uuid, epoch integer, binding uuid, kind text,
  account text, resource text, event_key text, event_kind text, version integer, digest text, body jsonb, correlation uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  org uuid := nullif(current_setting('app.organization_id', true), '')::uuid;
  workspace uuid := nullif(current_setting('app.workspace_id', true), '')::uuid;
  receipt uuid;
  previous_digest text;
BEGIN
  IF org IS NULL OR workspace IS NULL OR NOT tenant.route_matches(shard, epoch, true) THEN
    RAISE EXCEPTION 'Webhook scope unavailable' USING ERRCODE = '42501';
  END IF;
  IF body IS NULL OR jsonb_typeof(body) <> 'object' OR octet_length(body::text) > 128
    OR NOT (body ?& ARRAY['result', 'delayMs']) OR body - ARRAY['result', 'delayMs'] <> '{}'::jsonb
    OR coalesce(body->>'result', '') NOT IN ('success', 'retry', 'permanent')
    OR jsonb_typeof(body->'delayMs') <> 'number' OR body->>'delayMs' !~ '^[0-9]{1,5}$' THEN
    RAISE EXCEPTION 'Invalid webhook payload' USING ERRCODE = '23514';
  END IF;
  IF (body->>'delayMs')::integer > 30000 THEN
    RAISE EXCEPTION 'Invalid webhook delay' USING ERRCODE = '23514';
  END IF;
  -- The retry handles expiry cleanup deleting the conflicting row between the two statements.
  LOOP
    INSERT INTO tenant_webhooks.receipts (provider, account_ref, resource_ref, provider_event_id, event_type,
      schema_version, organization_id, workspace_id, binding_id, payload_digest, payload, correlation_id)
    VALUES (kind, account, resource, event_key, event_kind, version, org, workspace, binding, digest, body, correlation)
    ON CONFLICT (organization_id, workspace_id, provider, account_ref, resource_ref, provider_event_id) DO NOTHING
    RETURNING id INTO receipt;
    IF FOUND THEN EXIT; END IF;
    SELECT payload_digest INTO previous_digest FROM tenant_webhooks.receipts
    WHERE organization_id = org AND workspace_id = workspace AND provider = kind AND account_ref = account
      AND resource_ref = resource AND provider_event_id = event_key;
    IF FOUND THEN
      RETURN CASE WHEN previous_digest = digest THEN 'duplicate' ELSE 'conflict' END;
    END IF;
  END LOOP;
  INSERT INTO tenant_outbox.events (id, organization_id, workspace_id, actor_id, routing_version, event_type,
    schema_version, aggregate_type, aggregate_id, payload, idempotency_key, correlation_id, available_at)
  VALUES (receipt, org, workspace, actor, epoch, 'webhook.received', 1, 'workspace', workspace,
    body || jsonb_build_object('bindingId', binding), receipt, correlation, clock_timestamp());
  RETURN 'accepted';
END
$$;

CREATE FUNCTION tenant_webhooks.sync_dispatch()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE tenant_webhooks.receipts SET status = CASE WHEN NEW.status = 'dispatched' THEN 'queued'
    WHEN NEW.status = 'pending' AND NEW.attempts > 0 THEN 'retrying' ELSE NEW.status END,
    failure_code = NEW.failure_code,
    expires_at = CASE WHEN NEW.status IN ('failed', 'dead_lettered') THEN NEW.completed_at + interval '30 days' END
  WHERE id = NEW.id AND organization_id = NEW.organization_id AND workspace_id = NEW.workspace_id;
  RETURN NEW;
END
$$;
CREATE TRIGGER webhook_dispatch_status AFTER UPDATE OF status ON tenant_outbox.events FOR EACH ROW
  WHEN (NEW.event_type = 'webhook.received') EXECUTE FUNCTION tenant_webhooks.sync_dispatch();

CREATE FUNCTION tenant_webhooks.sync_job()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  UPDATE tenant_webhooks.receipts SET status = NEW.status, failure_code = NEW.failure_code,
    expires_at = NEW.completed_at + interval '30 days'
  WHERE id = NEW.idempotency_key AND organization_id = NEW.organization_id AND workspace_id = NEW.workspace_id;
  RETURN NEW;
END
$$;
CREATE TRIGGER webhook_job_status AFTER UPDATE OF status ON tenant_jobs.jobs FOR EACH ROW
  WHEN (NEW.job_type = 'webhook.process') EXECUTE FUNCTION tenant_webhooks.sync_job();

CREATE FUNCTION tenant_webhooks.maintain()
RETURNS TABLE (pending bigint, oldest_pending_ms double precision, dead_lettered bigint, pruned integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH expired AS (
    SELECT id FROM tenant_webhooks.receipts WHERE expires_at < statement_timestamp()
    ORDER BY expires_at, id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM tenant_webhooks.receipts r USING expired WHERE r.id = expired.id RETURNING r.id
  ), backlog AS (
    SELECT count(*) AS total, min(received_at) AS oldest FROM tenant_webhooks.receipts WHERE expires_at IS NULL
  )
  SELECT total, coalesce(extract(epoch FROM (statement_timestamp() - oldest)) * 1000, 0)::float8,
    (SELECT count(*) FROM tenant_webhooks.receipts WHERE status = 'dead_lettered'),
    (SELECT count(*)::integer FROM removed)
  FROM backlog
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA tenant_webhooks FROM PUBLIC;
DO $$
DECLARE
  runtime text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA tenant_webhooks TO %I', runtime);
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant_webhooks.accept(uuid, uuid, integer, uuid, text, text, text, text, text, integer, text, jsonb, uuid) TO %I', runtime);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shard_job_worker') THEN
    GRANT USAGE ON SCHEMA tenant_webhooks TO shard_job_worker;
    GRANT EXECUTE ON FUNCTION tenant_webhooks.maintain() TO shard_job_worker;
  END IF;
END
$$;

-- Keep the original queue implementation private and preserve its producer interface.
ALTER FUNCTION tenant_jobs.enqueue(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer)
  RENAME TO enqueue_internal;
REVOKE ALL ON FUNCTION tenant_jobs.enqueue_internal(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer) FROM PUBLIC;
DO $$
DECLARE
  producer text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('REVOKE ALL ON FUNCTION tenant_jobs.enqueue_internal(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer) FROM %I', producer);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'shard_job_worker') THEN
    REVOKE ALL ON FUNCTION tenant_jobs.enqueue_internal(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer) FROM shard_job_worker;
  END IF;
END
$$;

CREATE FUNCTION tenant_jobs.enqueue(actor uuid, shard uuid, epoch integer, kind text, version integer, body jsonb,
  dedupe uuid, correlation uuid, rank smallint, scheduled timestamptz, maximum integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF kind = 'webhook.process' THEN
    RAISE EXCEPTION 'Webhook jobs require a receipt' USING ERRCODE = '42501';
  END IF;
  RETURN tenant_jobs.enqueue_internal(actor, shard, epoch, kind, version, body, dedupe, correlation, rank, scheduled, maximum);
END
$$;
REVOKE ALL ON FUNCTION tenant_jobs.enqueue(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer) FROM PUBLIC;
DO $$
DECLARE
  producer text := CASE WHEN current_user = 'shard_migrator' THEN 'shard_runtime' ELSE 'marketing_tenant_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION tenant_jobs.enqueue(uuid, uuid, integer, text, integer, jsonb, uuid, uuid, smallint, timestamptz, integer) TO %I', producer);
END
$$;

CREATE OR REPLACE FUNCTION tenant_outbox.resolve(event uuid, expected_revision integer, shard uuid, decision text,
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
  IF decision = 'invalid' OR entry.schema_version <> 1 OR NOT (
    (entry.event_type = 'workspace.settings.removed' AND entry.payload = '{}'::jsonb)
    OR (entry.event_type = 'webhook.received' AND EXISTS (
      SELECT 1 FROM tenant_webhooks.receipts r
      WHERE r.id = entry.id AND r.organization_id = entry.organization_id AND r.workspace_id = entry.workspace_id
        AND (r.payload || jsonb_build_object('bindingId', r.binding_id)) = entry.payload
    ))) THEN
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
        IF entry.event_type = 'webhook.received' THEN
          target_job := tenant_jobs.enqueue_internal(entry.actor_id, shard, entry.routing_version, 'webhook.process', 1,
            entry.payload, entry.id, entry.correlation_id, 0::smallint, NULL, 5);
        ELSE
          target_job := tenant_jobs.enqueue(entry.actor_id, shard, entry.routing_version, 'internal.probe', 1,
            '{"result":"success","delayMs":0}'::jsonb, entry.id, entry.correlation_id, 0::smallint, NULL, 5);
        END IF;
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
