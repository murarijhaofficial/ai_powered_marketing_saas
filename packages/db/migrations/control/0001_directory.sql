CREATE SCHEMA control;
REVOKE ALL ON SCHEMA control FROM PUBLIC;

CREATE TABLE control.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0)
);

CREATE TABLE control.workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES control.organizations (id),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  UNIQUE (organization_id, id)
);

CREATE TABLE control.shards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lifecycle text NOT NULL DEFAULT 'provisioning'
    CHECK (lifecycle IN ('provisioning', 'active', 'draining', 'retired')),
  primary_ref text NOT NULL UNIQUE CHECK (primary_ref ~ '^DB_SHARD_[A-Z0-9_]{1,50}_URL$'),
  replica_ref text UNIQUE CHECK (replica_ref ~ '^DB_SHARD_[A-Z0-9_]{1,50}_URL$' AND replica_ref <> primary_ref)
);

CREATE TABLE control.organization_shards (
  organization_id uuid PRIMARY KEY REFERENCES control.organizations (id),
  shard_id uuid NOT NULL REFERENCES control.shards (id),
  routing_version integer NOT NULL DEFAULT 1 CHECK (routing_version > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused'))
);
CREATE INDEX organization_shards_shard_idx ON control.organization_shards (shard_id);

CREATE FUNCTION control.guard_assignment() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Shard assignments must be retained' USING ERRCODE = '23514';
  END IF;
  IF NEW.organization_id <> OLD.organization_id OR NEW.routing_version <> OLD.routing_version + 1
     OR (NEW.shard_id <> OLD.shard_id AND (OLD.status <> 'paused' OR NEW.status <> 'active')) THEN
    RAISE EXCEPTION 'Invalid shard assignment transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER guard_assignment BEFORE UPDATE OR DELETE ON control.organization_shards
  FOR EACH ROW EXECUTE FUNCTION control.guard_assignment();

GRANT USAGE ON SCHEMA control, control_meta TO marketing_directory_runtime;
GRANT SELECT ON control.organization_shards, control.shards TO marketing_directory_runtime;
GRANT SELECT (version) ON control_meta.migration_history TO marketing_directory_runtime;
