-- Application authorization is intentionally separate from the tenant database.
-- A short-lived decision must still be fresh after all local lock waits and at
-- commit. This bounds stale decisions; it does not make revocation atomic.
CREATE FUNCTION tenant_jobs.require_fresh_authorization()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  deadline timestamptz := nullif(current_setting('app.authorization_expires_at', true), '')::timestamptz;
BEGIN
  -- Schema owners retain controlled repair access; never grant ownership to runtime roles.
  IF session_user = pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = TG_RELID)) THEN RETURN NEW; END IF;
  IF deadline IS NULL OR NOT isfinite(deadline) OR deadline <= clock_timestamp()
    OR deadline > transaction_timestamp() + interval '2 seconds' THEN
    RAISE EXCEPTION 'Authorization decision expired' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION tenant_jobs.require_fresh_authorization() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER jobs_authorization_insert AFTER INSERT ON tenant_jobs.jobs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();
CREATE CONSTRAINT TRIGGER jobs_authorization_success AFTER UPDATE ON tenant_jobs.jobs
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (NEW.status = 'succeeded' OR (OLD.status = 'running' AND NEW.status = 'running'
    AND NEW.lease_expires_at > OLD.lease_expires_at)) EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();
CREATE CONSTRAINT TRIGGER outbox_authorization_insert AFTER INSERT ON tenant_outbox.events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();
CREATE CONSTRAINT TRIGGER outbox_authorization_dispatch AFTER UPDATE ON tenant_outbox.events
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.status = 'dispatched')
  EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();
CREATE CONSTRAINT TRIGGER receipt_authorization_insert AFTER INSERT ON tenant_webhooks.receipts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION tenant_jobs.require_fresh_authorization();

-- Match the claim ordering, rather than sorting every due row by priority.
CREATE INDEX jobs_claim_order ON tenant_jobs.jobs (priority DESC, run_at, id) WHERE status IN ('queued', 'retrying');
CREATE INDEX jobs_pending_age ON tenant_jobs.jobs (created_at) WHERE status IN ('queued', 'retrying');
CREATE INDEX jobs_receipt_lookup ON tenant_jobs.jobs (idempotency_key);
CREATE INDEX outbox_pending_age ON tenant_outbox.events (created_at) WHERE status = 'pending';
CREATE INDEX webhook_dead_letters ON tenant_webhooks.receipts (id) WHERE status = 'dead_lettered';

CREATE TABLE tenant_jobs.replay_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), job_id uuid NOT NULL,
  organization_id uuid NOT NULL, workspace_id uuid NOT NULL,
  operator_name name NOT NULL, ticket_id uuid NOT NULL, previous_failure text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE (job_id, ticket_id)
);
CREATE INDEX job_replay_retention ON tenant_jobs.replay_audit (recorded_at, id);

-- Invoker rights: only the schema owner has table access. Retain the original
-- logical operation key; never turn a successful job into another execution.
CREATE FUNCTION tenant_jobs.replay(job uuid, ticket uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE entry tenant_jobs.jobs%ROWTYPE;
BEGIN
  IF ticket IS NULL OR ticket = '00000000-0000-0000-0000-000000000000'::uuid THEN
    RAISE EXCEPTION 'Recovery ticket required' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO entry FROM tenant_jobs.jobs WHERE id = job AND status = 'dead_lettered'
    AND completed_at >= clock_timestamp() - interval '30 days' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM tenant.organization_routes WHERE organization_id = entry.organization_id
    AND enabled AND routing_version = entry.routing_version FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO tenant_jobs.replay_audit (job_id, organization_id, workspace_id, operator_name, ticket_id, previous_failure)
    VALUES (entry.id, entry.organization_id, entry.workspace_id, session_user, ticket, entry.failure_code)
    ON CONFLICT (job_id, ticket_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE tenant_jobs.jobs SET status = 'queued', attempts = 0, failure_code = NULL,
    completed_at = NULL, run_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = job;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION tenant_jobs.replay(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION tenant_outbox.replay(event uuid, ticket uuid)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE entry tenant_outbox.events%ROWTYPE;
BEGIN
  IF ticket IS NULL OR ticket = '00000000-0000-0000-0000-000000000000'::uuid THEN
    RAISE EXCEPTION 'Recovery ticket required' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO entry FROM tenant_outbox.events e WHERE e.id = event AND e.status = 'dead_lettered'
    AND e.completed_at >= clock_timestamp() - interval '30 days' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM tenant.organization_routes WHERE organization_id = entry.organization_id
    AND enabled AND routing_version = entry.routing_version FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO tenant_outbox.replay_audit (event_id, organization_id, workspace_id, operator_name, ticket_id, previous_failure)
    VALUES (entry.id, entry.organization_id, entry.workspace_id, session_user, ticket, entry.failure_code)
    ON CONFLICT (event_id, ticket_id) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE tenant_outbox.events SET status='pending', attempts=0, revision=entry.revision+1,
    failure_code=NULL, completed_at=NULL, available_at=clock_timestamp() WHERE id=event;
  RETURN true;
END
$$;

-- Preserve receipts while dependent work or the longer webhook dedupe window exists.
CREATE OR REPLACE FUNCTION tenant_jobs.prune()
RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH retained AS (
    SELECT j.id FROM tenant_jobs.jobs j WHERE j.completed_at < statement_timestamp() - interval '7 days'
      AND (j.status <> 'dead_lettered' OR j.completed_at < statement_timestamp() - interval '30 days')
      AND NOT EXISTS (SELECT 1 FROM tenant_webhooks.receipts r WHERE r.id = j.idempotency_key
        AND (r.expires_at IS NULL OR r.expires_at >= statement_timestamp()))
      AND NOT EXISTS (SELECT 1 FROM tenant_outbox.events e WHERE e.id = j.idempotency_key AND e.status = 'pending')
    ORDER BY j.completed_at, j.id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed AS (DELETE FROM tenant_jobs.jobs j USING retained WHERE j.id = retained.id RETURNING j.id),
  old_audit AS (SELECT a.id FROM tenant_jobs.replay_audit a WHERE a.recorded_at < statement_timestamp() - interval '90 days'
    AND NOT EXISTS (SELECT 1 FROM tenant_jobs.jobs j WHERE j.id = a.job_id AND j.completed_at IS NULL)
    ORDER BY a.recorded_at, a.id LIMIT 500 FOR UPDATE SKIP LOCKED),
  removed_audit AS (DELETE FROM tenant_jobs.replay_audit a USING old_audit e WHERE a.id = e.id RETURNING 1)
  SELECT count(*)::integer FROM removed
$$;

CREATE OR REPLACE FUNCTION tenant_outbox.prune()
RETURNS TABLE (events integer, audit integer) LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH expired AS (
    SELECT e.id FROM tenant_outbox.events e WHERE e.completed_at < statement_timestamp() - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM tenant_jobs.jobs j WHERE j.id = e.job_id AND j.completed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM tenant_webhooks.receipts r WHERE r.id = e.id
        AND (r.expires_at IS NULL OR r.expires_at >= statement_timestamp()))
    ORDER BY e.completed_at, e.id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed AS (DELETE FROM tenant_outbox.events e USING expired WHERE e.id = expired.id RETURNING 1),
  old_audit AS (
    SELECT a.id FROM tenant_outbox.replay_audit a WHERE a.recorded_at < statement_timestamp() - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM tenant_outbox.events e WHERE e.id = a.event_id AND e.status = 'pending')
    ORDER BY a.recorded_at, a.id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed_audit AS (DELETE FROM tenant_outbox.replay_audit a USING old_audit e WHERE a.id = e.id RETURNING 1)
  SELECT (SELECT count(*)::integer FROM removed), (SELECT count(*)::integer FROM removed_audit)
$$;

CREATE OR REPLACE FUNCTION tenant_webhooks.maintain()
RETURNS TABLE (pending bigint, oldest_pending_ms double precision, dead_lettered bigint, pruned integer)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH expired AS (
    SELECT r.id FROM tenant_webhooks.receipts r WHERE r.expires_at < statement_timestamp()
      AND NOT EXISTS (SELECT 1 FROM tenant_jobs.jobs j WHERE j.idempotency_key = r.id)
      AND NOT EXISTS (SELECT 1 FROM tenant_outbox.events e WHERE e.id = r.id)
    ORDER BY r.expires_at, r.id LIMIT 500 FOR UPDATE SKIP LOCKED
  ), removed AS (DELETE FROM tenant_webhooks.receipts r USING expired WHERE r.id = expired.id RETURNING 1),
  backlog AS (SELECT count(*) AS total, min(received_at) AS oldest FROM tenant_webhooks.receipts WHERE expires_at IS NULL)
  SELECT total, coalesce(extract(epoch FROM statement_timestamp() - oldest) * 1000, 0)::float8,
    (SELECT count(*) FROM tenant_webhooks.receipts WHERE status = 'dead_lettered'),
    (SELECT count(*)::integer FROM removed) FROM backlog
$$;
