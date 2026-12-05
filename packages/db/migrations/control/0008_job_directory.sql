CREATE SCHEMA job_directory;
REVOKE ALL ON SCHEMA job_directory FROM PUBLIC;

CREATE FUNCTION job_directory.shards()
RETURNS TABLE (id uuid, reference text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT id, primary_ref FROM control.shards WHERE lifecycle IN ('active', 'draining') ORDER BY id
$$;

CREATE FUNCTION job_directory.authorize(actor uuid, org uuid, workspace uuid, shard uuid, epoch integer, reference text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM control.organization_shards a JOIN control.shards s ON s.id = a.shard_id
      WHERE a.organization_id = org AND a.shard_id = shard AND a.routing_version = epoch
        AND a.status = 'active' AND s.lifecycle IN ('active', 'draining') AND s.primary_ref = reference
    ) THEN 'unavailable'
    WHEN control.can_access_workspace(actor, org, workspace, true) THEN 'allowed'
    ELSE 'denied' END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA job_directory FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'control_job_worker') THEN
    GRANT USAGE ON SCHEMA job_directory, control_meta TO control_job_worker;
    GRANT SELECT (version) ON control_meta.migration_history TO control_job_worker;
    GRANT EXECUTE ON FUNCTION job_directory.shards(),
      job_directory.authorize(uuid, uuid, uuid, uuid, integer, text) TO control_job_worker;
  END IF;
END
$$;
