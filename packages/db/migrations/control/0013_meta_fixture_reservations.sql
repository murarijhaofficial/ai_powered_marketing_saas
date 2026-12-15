-- Durable fixture holds. Neither the live webhook directory nor its readers use these rows.
CREATE TABLE control.meta_fixture_reservations (
  intent_id uuid PRIMARY KEY REFERENCES control.oauth_transactions (id),
  binding_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  asset_provider text NOT NULL CHECK (asset_provider IN ('facebook', 'instagram')),
  asset_id text NOT NULL CHECK (asset_id ~ '^[1-9][0-9]{0,19}$'),
  page_id text NOT NULL CHECK (page_id ~ '^[1-9][0-9]{0,19}$'),
  revoked_at timestamptz,
  CHECK (asset_provider <> 'facebook' OR asset_id = page_id),
  UNIQUE (asset_provider, asset_id)
);
ALTER TABLE control.meta_fixture_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE control.meta_fixture_reservations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON control.meta_fixture_reservations FROM PUBLIC;
DO $$
BEGIN
  EXECUTE format('CREATE POLICY meta_fixture_owner ON control.meta_fixture_reservations TO %I USING (true)', current_user);
END
$$;

-- First call commits the hold. The second locks the same hold and the current
-- authorization rows through tenant COMMIT. The intent ID is the tenant connection ID.
CREATE FUNCTION control.meta_fixture_reservation(digest text, org uuid, workspace uuid,
  intent uuid, expected_issuer text, callback_uri text, asset_kind text, asset text, page text, reserve boolean)
RETURNS TABLE (binding_id uuid, shard_id uuid, routing_version integer, primary_ref text, deadline text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  tx control.oauth_transactions%ROWTYPE;
  scope record;
  hold control.meta_fixture_reservations%ROWTYPE;
  expires timestamptz;
BEGIN
  IF expected_issuer IS DISTINCT FROM 'https://meta-login.fixture.invalid' OR
    callback_uri IS DISTINCT FROM 'https://meta-client.fixture.invalid/v1/oauth/meta/callback' THEN RETURN; END IF;
  SELECT t.* INTO tx FROM control.oauth_transactions t
    WHERE t.id = intent AND t.status = 'completed' AND t.provider = 'meta-fixture'
      AND t.issuer = expected_issuer AND t.redirect_uri = callback_uri
      AND t.organization_id = org AND t.workspace_id = workspace
      AND t.session_binding = sha256(convert_to('oauth-session:' || digest, 'UTF8'))
      AND t.expires_at > clock_timestamp() FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT * INTO scope FROM control.oauth_scope(digest, org, workspace);
  IF NOT FOUND OR scope.actor_id <> tx.actor_id OR scope.routing_version <> tx.routing_version THEN RETURN; END IF;

  IF reserve THEN
    INSERT INTO control.meta_fixture_reservations (intent_id, asset_provider, asset_id, page_id)
      VALUES (intent, asset_kind, asset, page) ON CONFLICT DO NOTHING;
  END IF;
  SELECT r.* INTO hold FROM control.meta_fixture_reservations r WHERE r.intent_id = intent FOR UPDATE;
  IF NOT FOUND OR hold.revoked_at IS NOT NULL OR
    ROW(hold.asset_provider, hold.asset_id, hold.page_id) IS DISTINCT FROM ROW(asset_kind, asset, page) THEN
    RETURN;
  END IF;
  expires := least(tx.expires_at, scope.session_expiry, transaction_timestamp() + interval '2 seconds');
  IF expires <= clock_timestamp() THEN
    RAISE EXCEPTION 'Fixture authorization expired' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT hold.binding_id, a.shard_id, a.routing_version, s.primary_ref, expires::text
    FROM control.organization_shards a JOIN control.shards s ON s.id = a.shard_id
    WHERE a.organization_id = org AND a.routing_version = tx.routing_version;
END
$$;

REVOKE ALL ON FUNCTION control.meta_fixture_reservation(text,uuid,uuid,uuid,text,text,text,text,text,boolean) FROM PUBLIC;
DO $$
DECLARE runtime_role text := CASE WHEN current_user = 'control_migrator' THEN 'control_runtime' ELSE 'marketing_directory_runtime' END;
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION control.meta_fixture_reservation(text,uuid,uuid,uuid,text,text,text,text,text,boolean) TO %I', runtime_role);
END
$$;
