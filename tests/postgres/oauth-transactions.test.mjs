import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createPrimaryConnection } from "../../packages/db/dist/connection.js";
import { migrate } from "../../packages/db/dist/migrations.js";
import { createOAuthTransactionStore } from "../../packages/db/dist/oauth-transactions.js";
import { createAuthStore } from "../../packages/db/dist/auth.js";
import { createApp } from "../../apps/api/dist/app.js";
import { configureSyntheticOAuth } from "../../apps/api/dist/synthetic-oauth.js";
import { createMetaOAuthFixture } from "../fixtures/meta-oauth.mjs";
import { graphRoot } from "../fixtures/meta-discovery.mjs";
import { listen } from "../http.mjs";

const { Client } = createRequire(new URL("../../packages/db/package.json", import.meta.url))("pg");
const express = createRequire(new URL("../../apps/api/package.json", import.meta.url))("express");
const hash = (value) => createHash("sha256").update(value);

test("OAuth intents on a restricted control primary", async (t) => {
  const endpoint = new URL(process.env.TEST_DATABASE_URL);
  assert.equal(endpoint.hostname, "127.0.0.1");
  const admin = new Client({ connectionString: endpoint.href });
  await admin.connect();
  const name = `f063_${randomUUID().replaceAll("-", "")}`;
  const roles = ["control_migrator", "control_runtime", "control_job_worker", "shard_reader"];
  const installed = [];
  let created = false;
  let owner;
  let runtime;
  let control;
  t.after(async () => {
    await control?.close();
    await runtime?.end();
    await owner?.end();
    try {
      if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
      for (const role of installed) await admin.query(`DROP ROLE "${role}"`);
    } finally {
      await admin.end();
    }
  });
  const passwords = new Map(roles.map((role) => [role, randomBytes(24).toString("hex")]));
  for (const role of roles) {
    await admin.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${passwords.get(role)}'`);
    installed.push(role);
  }
  await admin.query(`CREATE DATABASE "${name}"`);
  created = true;
  await admin.query(`REVOKE CONNECT, TEMP ON DATABASE "${name}" FROM PUBLIC`);
  await admin.query(`GRANT CONNECT ON DATABASE "${name}" TO ${roles.join(", ")}`);
  await admin.query(`GRANT CREATE ON DATABASE "${name}" TO control_migrator`);
  function url(role) {
    const result = new URL(endpoint);
    result.pathname = `/${name}`;
    result.username = role;
    result.password = passwords.get(role);
    return result.href;
  }
  const env = { NODE_ENV: "test", DB_CONTROL_DIRECT_URL: url("control_migrator"), DB_MIGRATION_APPLY: "1" };
  const installedPlan = await migrate("control", "apply", env);
  assert.equal(installedPlan.length, 12);
  assert.ok(installedPlan.every(({ status }) => status === "applied"));
  assert.deepEqual(await migrate("control", "apply", env), installedPlan);
  owner = new Client({ connectionString: url("control_migrator") });
  runtime = new Client({ connectionString: url("control_runtime") });
  await owner.connect();
  await runtime.connect();
  control = createPrimaryConnection({ connectionString: url("control_runtime"), tls: false },
    { DB_POOL_MAX: 5, DB_CONNECT_TIMEOUT_MS: 2_000, DB_STATEMENT_TIMEOUT_MS: 5_000, DB_IDLE_TIMEOUT_MS: 30_000 });

  const [org, workspace, otherOrg, otherWorkspace, actor, outsider, peer, shard] = Array.from({ length: 8 }, () => randomUUID());
  const tokens = Array.from({ length: 5 }, () => randomBytes(32).toString("base64url"));
  const sessions = tokens.map((token) => hash(token).digest("hex"));
  await owner.query("insert into control.actors (id) values ($1), ($2), ($3)", [actor, outsider, peer]);
  await owner.query("insert into control.organizations (id, name) values ($1, 'A'), ($2, 'B')", [org, otherOrg]);
  await owner.query("insert into control.workspaces (organization_id, id, name) values ($1, $2, 'A'), ($3, $4, 'B')",
    [org, workspace, otherOrg, otherWorkspace]);
  await owner.query("insert into control.shards (id, lifecycle, primary_ref) values ($1, 'active', 'DB_SHARD_TEST_URL')", [shard]);
  await owner.query("insert into control.organization_shards (organization_id, shard_id) values ($1,$3), ($2,$3)", [org, otherOrg, shard]);
  await owner.query("insert into control.organization_memberships (organization_id, actor_id, role) values ($1,$3,'admin'), ($2,$3,'admin'), ($1,$4,'admin'), ($1,$5,'member')",
    [org, otherOrg, actor, peer, outsider]);
  await owner.query("insert into control.workspace_memberships (organization_id, workspace_id, actor_id, role) values ($1,$2,$3,'viewer')",
    [org, workspace, outsider]);
  const createSession = (value, user) => owner.query(`insert into control.auth_sessions
    (token_digest, actor_id, expires_at, absolute_expires_at)
    values ($1, $2, now() + interval '30 minutes', now() + interval '12 hours')`, [value, user]);
  await createSession(sessions[0], actor);
  await createSession(sessions[1], actor);
  await createSession(sessions[2], outsider);
  await createSession(sessions[3], peer);
  await createSession(sessions[4], actor);
  const scope = { sessionDigest: sessions[0], organizationId: org, workspaceId: workspace, requestId: randomUUID() };
  const binding = { provider: "synthetic", issuer: "https://issuer.invalid", redirectUri: "https://app.invalid/callback" };
  const key = randomBytes(32);
  const store = createOAuthTransactionStore(control, binding, key);
  const proof = (started, overrides = {}) => ({ ...binding, state: started.state, ...overrides });

  await t.test("validates exact provider, issuer, redirect and trusted session and tenant bindings", async () => {
    for (const override of [{ issuer: "http://issuer.invalid" }, { issuer: "https://issuer.invalid?" },
      { redirectUri: "https://app.invalid/callback#" }, { redirectUri: "https://user@app.invalid/callback" }]) {
      assert.throws(() => createOAuthTransactionStore(control, { ...binding, ...override }, key), { category: "configuration" });
    }
    assert.equal(await store.start({ ...scope, organizationId: otherOrg }), null);
    assert.equal(await store.start({ ...scope, sessionDigest: sessions[2] }), null);
    const started = await store.start(scope);
    const callback = proof(started);
    for (const wrong of [{ provider: "other" }, { issuer: `${binding.issuer}/` },
      { redirectUri: `${binding.redirectUri}?next=elsewhere` }]) {
      assert.ok(await store.claim(scope, { ...callback, ...wrong }) === null);
      const changedConfig = createOAuthTransactionStore(control, { ...binding, ...wrong }, key);
      assert.ok(await changedConfig.claim(scope, { ...callback, ...wrong }) === null);
    }
    for (const wrong of [{ sessionDigest: sessions[1] }, { sessionDigest: sessions[2] }, { sessionDigest: sessions[3] },
      { organizationId: otherOrg, workspaceId: otherWorkspace }, { workspaceId: otherWorkspace }]) {
      assert.ok(await store.claim({ ...scope, ...wrong }, callback) === null);
    }
    const persisted = (await owner.query(`select state_digest, session_binding, verifier_envelope,
      expires_at > clock_timestamp() and expires_at <= clock_timestamp() + interval '5 minutes' as timely
      from control.oauth_transactions where id = $1`, [started.intentId])).rows[0];
    assert.ok(persisted.timely && persisted.state_digest === hash(started.state).digest("hex"));
    assert.ok(!persisted.session_binding.equals(Buffer.from(scope.sessionDigest, "hex")));
    const result = await store.claim(scope, callback);
    assert.equal(result.intentId, started.intentId);
    assert.equal(started.challengeMethod, "S256");
    assert.ok(started.challenge === hash(result.verifier).digest("base64url"));
    assert.ok(!persisted.verifier_envelope.includes(Buffer.from(result.verifier, "base64url")));
    assert.ok(await store.claim(scope, callback) === null);
    assert.equal(await store.finish({ ...scope, sessionDigest: sessions[3] }, result.intentId, "completed"), false);
    assert.equal(await store.finish(scope, result.intentId, "completed"), true);
    assert.equal(await store.finish(scope, result.intentId, "failed"), false);
  });

  await t.test("invalidates expired, cancelled, revoked and rerouted intents", async () => {
    const expired = await store.start(scope);
    await owner.query("update control.oauth_transactions set expires_at = clock_timestamp() where id = $1", [expired.intentId]);
    assert.ok(await store.claim(scope, proof(expired)) === null);
    assert.equal(await store.cancel(scope, expired.state), false);
    const cancelled = await store.start(scope);
    assert.equal(await store.cancel(scope, cancelled.state), true);
    assert.equal(await store.cancel(scope, cancelled.state), false);
    assert.ok(await store.claim(scope, proof(cancelled)) === null);
    const rerouted = await store.start(scope);
    await owner.query("update control.organization_shards set routing_version = routing_version + 1 where organization_id = $1", [org]);
    assert.ok(await store.claim(scope, proof(rerouted)) === null);
    const revoked = await store.start(scope);
    await owner.query("update control.organization_memberships set role = 'member' where organization_id = $1 and actor_id = $2", [org, actor]);
    assert.ok(await store.claim(scope, proof(revoked)) === null);
    await owner.query("update control.organization_memberships set role = 'admin' where organization_id = $1 and actor_id = $2", [org, actor]);
    const logoutScope = { ...scope, sessionDigest: sessions[1] };
    const loggedOut = await store.start(logoutScope);
    await owner.query("delete from control.auth_sessions where token_digest = $1", [sessions[1]]);
    assert.ok(await store.claim(logoutScope, proof(loggedOut)) === null);
  });

  await t.test("checks the database deadline after waiting on authorization locks", async () => {
    const started = await store.start(scope);
    await owner.query("update control.oauth_transactions set expires_at = clock_timestamp() + interval '2 seconds' where id = $1",
      [started.intentId]);
    await owner.query("begin");
    await owner.query("select id from control.actors where id = $1 for update", [actor]);
    const result = store.claim(scope, proof(started));
    try {
      let locked = false;
      for (let attempt = 0; attempt < 100 && !locked; attempt++) {
        const activity = await admin.query(`select exists (select 1 from pg_stat_activity
          where datname = $1 and usename = 'control_runtime' and wait_event_type = 'Lock'
            and query like '%from control.oauth_transition%') as locked`, [name]);
        locked = activity.rows[0].locked;
        if (!locked) await setTimeout(10);
      }
      assert.ok(locked);
      await owner.query(`select pg_sleep(greatest(0, extract(epoch from expires_at - clock_timestamp())))
        from control.oauth_transactions where id = $1`, [started.intentId]);
    } finally {
      await owner.query("rollback");
      assert.ok(await result === null);
    }
    assert.deepEqual((await owner.query("select status from control.oauth_transactions where id = $1",
      [started.intentId])).rows, [{ status: "pending" }]);
  });

  await t.test("racing claims yield one verifier and one audit event", async () => {
    const started = await store.start(scope);
    const outcomes = await Promise.all([store.claim(scope, proof(started)), store.claim(scope, proof(started))]);
    assert.equal(outcomes.filter(Boolean).length, 1);
    assert.deepEqual((await owner.query("select status, verifier_envelope from control.oauth_transactions where id = $1",
      [started.intentId])).rows, [{ status: "claimed", verifier_envelope: null }]);
    assert.equal(await store.finish(scope, started.intentId, "failed"), true);
    assert.deepEqual((await owner.query(`select transition from control.oauth_audit_events where intent_id = $1
      order by occurred_at`, [started.intentId])).rows.map(({ transition }) => transition), ["started", "claimed", "failed"]);
  });

  await t.test("a failed envelope check rolls back consumption and audit", async () => {
    const started = await store.start(scope);
    const wrongKey = createOAuthTransactionStore(control, binding, randomBytes(32));
    await assert.rejects(wrongKey.claim(scope, proof(started)), { message: "Database operation failed (unexpected)" });
    assert.deepEqual((await owner.query("select transition from control.oauth_audit_events where intent_id = $1",
      [started.intentId])).rows, [{ transition: "started" }]);
    assert.ok(await store.claim(scope, proof(started)));
  });

  await t.test("runtime can only use the scoped routines and the worker and reader grants stay closed", async () => {
    await assert.rejects(runtime.query("select * from control.oauth_transactions"), { code: "42501" });
    await assert.rejects(runtime.query("delete from control.oauth_audit_events"), { code: "42501" });
    await assert.rejects(runtime.query("select * from control.oauth_scope($1,$2,$3)", [sessions[0], org, workspace]), { code: "42501" });
    const result = await owner.query(`select relforcerowsecurity from pg_class
      where oid in ('control.oauth_transactions'::regclass, 'control.oauth_audit_events'::regclass)`);
    assert.deepEqual(result.rows.map((row) => row.relforcerowsecurity), [true, true]);
    const denied = await owner.query(`select has_function_privilege(role, proc.oid, 'EXECUTE') as allowed
      from pg_proc proc cross join unnest(array['control_job_worker','shard_reader']) as roles(role)
      where proc.pronamespace = 'control'::regnamespace and proc.proname like 'oauth_%'`);
    assert.equal(denied.rowCount, 6);
    assert.ok(denied.rows.every(({ allowed }) => !allowed));
    const audit = await owner.query(`select column_name from information_schema.columns
      where table_schema = 'control' and table_name = 'oauth_audit_events' order by ordinal_position`);
    assert.deepEqual(audit.rows.map(({ column_name }) => column_name),
      ["id", "occurred_at", "request_id", "intent_id", "actor_id", "organization_id", "workspace_id", "provider", "transition"]);
  });

  await t.test("restricted Meta fixture uses the common OAuth transaction boundary", async (fixtureTest) => {
    const priorMode = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    fixtureTest.after(() => {
      if (priorMode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = priorMode;
    });
    const origin = "https://meta-browser.fixture.invalid";
    const auth = { store: createAuthStore(control), config: { NODE_ENV: "test", AUTH_ORIGIN: origin,
      AUTH_RATE_LIMIT_KEY: randomBytes(32).toString("hex"), AUTH_TRUSTED_PROXIES: ["127.0.0.1"] } };
    const options = { auth, control, key: randomBytes(32) };
    const startPath = `/v1/organizations/${org}/workspaces/${workspace}/oauth/meta/start`;
    async function mount(subtest, settings = {}) {
      const fixture = createMetaOAuthFixture({ ...options, ...settings });
      const app = express();
      app.set("trust proxy", ["127.0.0.1"]);
      app.use((_request, response, next) => {
        response.set("X-Request-Id", randomUUID()).set("Cache-Control", "no-store");
        next();
      });
      app.use(fixture.router);
      app.use(createApp(async () => true, auth));
      return { ...fixture, base: await listen(subtest, createServer(app)) };
    }
    function send(fixture, path, { method = "GET", session = 0, headers = {} } = {}) {
      return new Promise((resolve, reject) => {
        const outgoing = request(fixture.base + path, { method, headers: {
          Host: fixture.callbackHost, "X-Forwarded-Proto": "https", Cookie: "__Host-session=" + tokens[session],
          Origin: origin, "X-CSRF-Protection": "1", ...headers,
        } }, async (response) => {
          try {
            const text = await Array.fromAsync(response);
            resolve({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(text)) });
          } catch (error) {
            reject(error);
          }
        });
        outgoing.on("error", reject);
        outgoing.end();
      });
    }
    async function start(fixture) {
      const result = await send(fixture, startPath, { method: "POST" });
      assert.equal(result.status, 200);
      return new URL(result.body.authorizationUrl);
    }
    const callback = (fixture, query, options) => send(fixture, fixture.callbackPath + "?" + query, options);

    const scopes = ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "read_insights",
      "instagram_basic", "instagram_content_publish", "instagram_manage_insights"];
    const allPermissions = { requested: scopes, granted: scopes, approved: scopes };
    const page = { id: "401", tasks: ["CREATE_CONTENT", "ANALYZE"], access_token: "fixture-page-private" };
    const detail = { id: page.id, instagram_business_account: { id: "501", account_type: "BUSINESS" },
      ppa_complete: true };
    const discovery = { organizationId: org, workspaceId: workspace, pages: { data: [page] },
      details: { [page.id]: detail },
      assetGrants: [{ pageId: page.id, instagramId: "501", permissions: scopes }] };
    const discover = async (fixture) => callback(fixture, fixture.authorize(await start(fixture)));

    await fixtureTest.test("returns only validated fixture assets and evaluates capability conditions", async (subtest) => {
      const reads = [];
      const fixture = await mount(subtest, { ...allPermissions, discovery: { ...discovery, onRead: (proof) => { reads.push(proof); } } });
      const result = await discover(fixture);
      assert.equal(result.status, 200);
      const capabilities = { account_discovery: true, organic_publishing: true, analytics: true };
      assert.deepEqual(result.body, { status: "completed", discovery: { assets: [
        { provider: "facebook", id: "401", capabilities },
        { provider: "instagram", id: "501", pageId: "401", accountType: "BUSINESS", capabilities },
      ] } });
      assert.equal(result.headers["cache-control"], "no-store");
      assert.deepEqual(reads.map(({ url }) => url), [
        graphRoot + "/me/accounts?fields=id,tasks,access_token",
        graphRoot + "/401?fields=id,instagram_business_account,ppa_complete",
      ]);
      assert.ok(reads.every(({ method, redirect, signal }) => method === "GET" && redirect === "error" && signal.aborted));
      const audit = await owner.query("select transition from control.oauth_audit_events where request_id = $1",
        [result.headers["x-request-id"]]);
      assert.deepEqual(audit.rows.map(({ transition }) => transition).sort(), ["claimed", "completed"]);

      const second = await mount(subtest, { ...allPermissions, discovery: { ...discovery,
        pages: { data: [{ ...page, tasks: ["ANALYZE"], access_token: null }] },
        details: { "401": { ...detail, ppa_complete: false, instagram_business_account: { id: "501", account_type: "CREATOR" } } },
      } });
      const assets = (await discover(second)).body.discovery.assets;
      assert.deepEqual(assets.map(({ accountType, capabilities }) => [accountType, capabilities]), [
        [undefined, { account_discovery: true, organic_publishing: false, analytics: false }],
        ["CREATOR", { account_discovery: true, organic_publishing: false, analytics: true }],
      ]);
    });

    await fixtureTest.test("requires independent requested, inspected, approved and per-asset grants", async (subtest) => {
      for (const property of ["requested", "granted", "approved", "asset"]) {
        const limited = scopes.filter((scope) => scope !== "instagram_basic");
        const configured = property === "asset" ? { ...discovery,
          assetGrants: [{ ...discovery.assetGrants[0], permissions: limited }] } : discovery;
        const fixture = await mount(subtest, { ...allPermissions, [property]: limited, discovery: configured });
        assert.deepEqual((await discover(fixture)).body.discovery.assets.map(({ provider }) => provider), ["facebook"]);
      }
      const fixture = await mount(subtest, { ...allPermissions, discovery, onExchange: () => Response.json({
        app_id: "101", account_id: "fixture-user", token_type: "Bearer", expires_in: 60,
        access_token: "fixture-access", scope: "pages_show_list",
      }) });
      const assets = (await discover(fixture)).body.discovery.assets;
      assert.deepEqual(assets, [{ provider: "facebook", id: "401", capabilities: {
        account_discovery: true, organic_publishing: false, analytics: false,
      } }]);
    });

    await fixtureTest.test("rejects malformed, untrusted and late discovery without partial results", async (subtest) => {
      const cases = [
        { pages: { data: [page, page] } },
        { pages: { data: Array(9).fill(page) } },
        { pages: { data: [{ ...page, id: "../private" }] } },
        { pages: { data: [{ ...page, tasks: ["CREATE_CONTENT", "CREATE_CONTENT"] }] } },
        { pages: { data: [page], paging: { next: "https://wrong.fixture.invalid/private" } } },
        { assetGrants: [] },
        { details: { "401": { ...detail, id: "402" } } },
        { details: { "401": { ...detail, instagram_business_account: { id: "502", account_type: "BUSINESS" } } } },
        { onRead: () => new Response('{"data":[],"data":[]}', { headers: { "Content-Type": "application/json" } }) },
        { onRead: () => Response.json({ data: [] }, { status: 302 }) },
        { onRead: () => Object.defineProperty(Response.json({ data: [] }), "url",
          { value: "https://wrong.fixture.invalid/private" }) },
        { onRead: () => new Response(" ".repeat(16_385), { headers: { "Content-Type": "application/json" } }) },
        { onRead: async () => { await setTimeout(80); return Response.json({ data: [] }); } },
      ];
      for (const scenario of cases) {
        const fixture = await mount(subtest, { ...allPermissions, timeoutMs: 40, discovery: { ...discovery, ...scenario } });
        const query = fixture.authorize(await start(fixture));
        const result = await callback(fixture, query);
        assert.equal(result.status, 400);
        assert.doesNotMatch(JSON.stringify(result.body), /private|fixture\.invalid|assets/);
        assert.equal((await callback(fixture, query)).status, 400);
      }
      for (const [link, instagramId] of [[null, null], [{ id: "501", account_type: "PERSONAL" }, "501"]]) {
        const fixture = await mount(subtest, { ...allPermissions, discovery: { ...discovery,
          assetGrants: [{ ...discovery.assetGrants[0], instagramId }],
          details: { "401": { ...detail, instagram_business_account: link } },
        } });
        assert.deepEqual((await discover(fixture)).body.discovery.assets.map(({ provider }) => provider), ["facebook"]);
      }
    });

    await fixtureTest.test("fences discovery by workspace, session and current completion authorization", async (subtest) => {
      let reads = 0;
      const fixture = await mount(subtest, { ...allPermissions, discovery: { ...discovery, onRead: async ({ url }) => {
        reads++;
        if (url.startsWith(graphRoot + "/me/")) {
          await owner.query("delete from control.auth_sessions where token_digest = $1", [sessions[4]]);
        }
      } } });
      const wrongPath = `/v1/organizations/${otherOrg}/workspaces/${otherWorkspace}/oauth/meta/start`;
      const wrongStart = await send(fixture, wrongPath, { method: "POST" });
      assert.equal(wrongStart.status, 200);
      assert.equal((await callback(fixture, fixture.authorize(wrongStart.body.authorizationUrl))).status, 400);
      const ownStart = await send(fixture, startPath, { method: "POST", session: 4 });
      assert.equal(ownStart.status, 200);
      const ownQuery = fixture.authorize(ownStart.body.authorizationUrl);
      assert.equal((await callback(fixture, ownQuery)).status, 400);
      assert.equal(reads, 0);
      const revoked = await callback(fixture, ownQuery, { session: 4 });
      assert.equal(revoked.status, 400);
      assert.doesNotMatch(JSON.stringify(revoked.body), /assets|fixture-page/);
      assert.equal(reads, 2);
      const audit = await owner.query("select transition from control.oauth_audit_events where request_id = $1",
        [revoked.headers["x-request-id"]]);
      assert.deepEqual(audit.rows.map(({ transition }) => transition), ["claimed"]);
    });

    await fixtureTest.test("requires exact authorization parameters and issuer, then completes once", async (subtest) => {
      let exchanges = 0;
      const fixture = await mount(subtest, { onExchange: () => { exchanges++; } });
      const url = await start(fixture);
      assert.equal(url.origin + url.pathname, "https://meta-login.fixture.invalid/v26.0/dialog/oauth");
      assert.deepEqual(Object.keys(Object.fromEntries(url.searchParams)).sort(), [
        "client_id", "code_challenge", "code_challenge_method", "config_id", "redirect_uri", "response_type", "state",
      ]);
      assert.equal(url.searchParams.get("client_id"), "101");
      assert.equal(url.searchParams.get("config_id"), "202");
      assert.equal(url.searchParams.get("redirect_uri"), "https://" + fixture.callbackHost + fixture.callbackPath);
      for (const [name, value] of [["code_challenge_method", "plain"], ["code_challenge", "bad"],
        ["config_id", "303"], ["redirect_uri", "https://wrong.fixture.invalid/callback"]]) {
        const altered = new URL(url);
        altered.searchParams.set(name, value);
        assert.throws(() => fixture.authorize(altered), /Invalid Meta fixture authorization/);
      }
      const missingPkce = new URL(url);
      missingPkce.searchParams.delete("code_challenge_method");
      assert.throws(() => fixture.authorize(missingPkce), /Invalid Meta fixture authorization/);
      assert.throws(() => fixture.authorize(url.href.replace(url.hostname, "wrong.fixture.invalid")),
        /Invalid Meta fixture authorization/);

      const query = fixture.authorize(url);
      const missing = new URLSearchParams(query);
      missing.delete("iss");
      const wrong = new URLSearchParams(query);
      wrong.set("iss", "https://www.facebook.com");
      const duplicate = new URLSearchParams(query);
      duplicate.append("iss", query.get("iss"));
      for (const invalid of [missing, wrong, duplicate]) assert.equal((await callback(fixture, invalid)).status, 400);
      assert.equal((await callback(fixture, query, { session: 1 })).status, 400);
      assert.equal((await callback(fixture, query, { headers: { "X-Forwarded-Proto": "http" } })).status, 400);
      assert.equal((await callback(fixture, query, { headers: { Host: "wrong.fixture.invalid" } })).status, 400);
      assert.equal((await send(fixture, fixture.callbackPath + "/?" + query)).status, 404);
      const other = await mount(subtest, { configId: "303" });
      assert.equal((await callback(other, query)).status, 400);
      assert.equal(exchanges, 0);
      const results = await Promise.all([callback(fixture, query), callback(fixture, query)]);
      assert.deepEqual(results.map(({ status }) => status).sort(), [200, 400]);
      const completed = results.find(({ status }) => status === 200);
      assert.deepEqual(completed.body, { status: "completed" });
      assert.equal(completed.headers["cache-control"], "no-store");
      assert.equal(exchanges, 1);
    });

    await fixtureTest.test("rejects invalid verifier binding, expired code and downgrade after claim", async (subtest) => {
      let exchanges = 0;
      const fixture = await mount(subtest, { onExchange: () => { exchanges++; } });
      const first = await start(fixture);
      const changed = new URL(first);
      changed.searchParams.set("code_challenge", randomBytes(32).toString("base64url"));
      const wrongVerifier = fixture.authorize(changed);
      assert.equal((await callback(fixture, wrongVerifier)).status, 400);
      assert.equal((await callback(fixture, fixture.authorize(first))).status, 400);
      const expired = fixture.authorize(await start(fixture), { expiresInMs: 0 });
      assert.equal((await callback(fixture, expired)).status, 400);
      const deniedUrl = await start(fixture);
      assert.deepEqual((await callback(fixture, fixture.authorize(deniedUrl, { denied: true }))).body, { status: "denied" });
      assert.equal((await callback(fixture, fixture.authorize(deniedUrl))).status, 400);
      assert.equal(exchanges, 0);
    });

    await fixtureTest.test("independently rejects missing requested, granted and approved permissions", async (subtest) => {
      for (const property of ["requested", "granted", "approved"]) {
        let exchanges = 0;
        const fixture = await mount(subtest, { [property]: [], onExchange: () => { exchanges++; } });
        const query = fixture.authorize(await start(fixture));
        assert.equal((await callback(fixture, query)).status, 400);
        assert.equal(exchanges, 0);
        assert.equal((await callback(fixture, query)).status, 400);
      }
    });

    await fixtureTest.test("rejects substituted endpoints, malformed app evidence and uncertain results without retry", async (subtest) => {
      const privateValue = "fixture-token-and-url-sentinel";
      const grant = (appId) => Response.json({ app_id: appId, account_id: "fixture-user", token_type: "Bearer",
        expires_in: 60, access_token: privateValue, scope: "pages_show_list" });
      const cases = [
        () => Object.defineProperty(grant("101"), "url", { value: "https://wrong.fixture.invalid/" + privateValue }),
        () => grant("999"),
        () => new Response("{", { headers: { "Content-Type": "application/json" } }),
        () => { throw new Error("https://meta-graph.fixture.invalid/token?" + privateValue); },
        async () => { await setTimeout(100); return grant("101"); },
      ];
      for (const result of cases) {
        let exchanges = 0;
        let dispatched;
        const fixture = await mount(subtest, { timeoutMs: 35, onExchange: (request) => {
          exchanges++;
          dispatched = request;
          return result();
        } });
        const url = await start(fixture);
        const query = fixture.authorize(url);
        const rejected = await callback(fixture, query);
        assert.equal(rejected.status, 400);
        assert.doesNotMatch(JSON.stringify(rejected.body), /fixture-token-and-url-sentinel|fixture\.invalid/);
        assert.equal((await callback(fixture, fixture.authorize(url))).status, 400);
        assert.equal(exchanges, 1);
        assert.equal(dispatched.url, "https://meta-graph.fixture.invalid/v26.0/oauth/access_token");
        assert.equal(dispatched.redirect, "error");
        assert.ok(dispatched.signal.aborted);
        const audit = await owner.query("select * from control.oauth_audit_events where request_id = $1",
          [rejected.headers["x-request-id"]]);
        assert.deepEqual(audit.rows.map(({ transition }) => transition).sort(), ["claimed", "failed"]);
        assert.ok(!JSON.stringify(audit.rows).includes(privateValue));
      }
    });

    await fixtureTest.test("keeps normal API isolated and denies a mounted fixture in production", async (subtest) => {
      const fixture = await mount(subtest);
      const query = fixture.authorize(await start(fixture));
      const normal = { ...fixture, base: await listen(subtest, createServer(createApp(async () => true, auth))) };
      assert.equal((await send(normal, startPath, { method: "POST" })).status, 404);
      assert.equal((await callback(normal, query)).status, 404);
      process.env.NODE_ENV = "production";
      try {
        assert.throws(() => createMetaOAuthFixture(options), /Meta fixture requires test mode/);
        assert.throws(() => fixture.authorize("synthetic"), /Meta fixture requires test mode/);
        assert.equal((await send(fixture, startPath, { method: "POST" })).status, 404);
        assert.equal((await callback(fixture, query)).status, 404);
      } finally {
        process.env.NODE_ENV = "test";
      }
    });
  });

  await t.test("synthetic start and callback over HTTP", async (http) => {
    const previousMode = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    http.after(() => {
      if (previousMode === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousMode;
    });
    const host = "callback.synthetic.invalid";
    const origin = "https://client.synthetic.invalid";
    const path = "/v1/oauth/synthetic/callback";
    const redirectUri = "https://" + host + path;
    const configuration = { NODE_ENV: "test", DATABASE_URL: url("control_runtime"),
      OAUTH_SYNTHETIC_VERIFIER_KEY: randomBytes(32).toString("hex"), OAUTH_SYNTHETIC_REDIRECT_URI: redirectUri };
    const accessToken = "synthetic-access-no-leak";
    const refreshToken = "synthetic-refresh-no-leak";
    const providerSecret = "synthetic-provider-secret-no-leak";
    const requests = [];
    let checkClaim;
    let failExchange = false;
    const oauth = configureSyntheticOAuth(configuration, async (request) => {
      const fields = new URLSearchParams(request.body);
      requests.push(fields);
      await checkClaim?.();
      if (failExchange) throw new Error(`${request.body} ${accessToken} ${refreshToken} ${providerSecret}`);
      return Response.json({ access_token: accessToken, refresh_token: refreshToken, token_type: "Bearer", expires_in: 60,
        scope: "profile", account_id: "synthetic-account" });
    });
    http.after(() => oauth.store.close());
    const auth = { store: createAuthStore(control), config: { NODE_ENV: "test", AUTH_ORIGIN: origin,
      AUTH_RATE_LIMIT_KEY: randomBytes(32).toString("hex"), AUTH_TRUSTED_PROXIES: ["127.0.0.1"] } };
    const base = await listen(http, createServer(createApp(async () => true, auth, undefined, undefined, undefined, oauth)));
    const startPath = (organizationId = org, workspaceId = workspace, provider = "synthetic") =>
      `/v1/organizations/${organizationId}/workspaces/${workspaceId}/oauth/${provider}/start`;
    const writeHeaders = { Origin: origin, "X-CSRF-Protection": "1" };
    function send(target, { method = "GET", session = 0, headers = {}, body, address = base } = {}) {
      return new Promise((resolve, reject) => {
        const cookies = session < 0 ? {} : { Cookie: "__Host-session=" + tokens[session] };
        const req = request(address + target, { method, headers: {
          Host: host, "X-Forwarded-Proto": "https", ...cookies, ...headers,
        } }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", reject);
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
        });
        req.on("error", reject);
        req.end(body);
      });
    }
    const post = (target, options) => send(target, { method: "POST", headers: writeHeaders, ...options });
    async function start() {
      const response = await post(startPath());
      assert.equal(response.status, 200);
      assert.equal(response.headers["cache-control"], "no-store");
      const destination = new URL(JSON.parse(response.text).authorizationUrl);
      assert.equal(destination.origin + destination.pathname, "https://oauth.synthetic.invalid/authorize");
      assert.equal(destination.searchParams.get("redirect_uri"), redirectUri);
      assert.equal(destination.searchParams.get("code_challenge_method"), "S256");
      assert.ok(/^[A-Za-z0-9_-]{43}$/.test(destination.searchParams.get("code_challenge")));
      const { rows: [intent] } = await owner.query(
        "select intent_id from control.oauth_audit_events where request_id = $1 and transition = 'started'",
        [response.headers["x-request-id"]]);
      return { id: intent.intent_id, state: destination.searchParams.get("state"),
        challenge: destination.searchParams.get("code_challenge") };
    }
    const params = (intent) => new URLSearchParams({ state: intent.state, iss: "https://oauth.synthetic.invalid",
      code: randomBytes(24).toString("base64url") });
    const callback = (query, options) => send(path + "?" + query, options);
    const status = async (intent) => (await owner.query(
      "select status, verifier_envelope is null as erased from control.oauth_transactions where id = $1", [intent.id])).rows[0];

    await http.test("a valid callback completes once and returns a fixed, non-cacheable result", async () => {
      const intent = await start();
      const query = params(intent);
      const before = requests.length;
      checkClaim = async () => assert.deepEqual(await status(intent), { status: "claimed", erased: true });
      const results = await Promise.all([callback(query), callback(query)]).finally(() => { checkClaim = undefined; });
      assert.deepEqual(results.map((result) => result.status).sort(), [200, 400]);
      assert.equal(requests.length - before, 1);
      const fields = requests.at(-1);
      assert.ok(fields.get("code") === query.get("code"));
      assert.ok(hash(fields.get("code_verifier")).digest("base64url") === intent.challenge);
      assert.equal(fields.get("redirect_uri"), redirectUri);
      const result = results.find((item) => item.status === 200);
      assert.deepEqual(JSON.parse(result.text), { status: "completed" });
      assert.equal(result.headers["cache-control"], "no-store");
      assert.equal(result.headers["referrer-policy"], "no-referrer");
      assert.equal(result.headers.location, undefined);
      assert.deepEqual(await status(intent), { status: "completed", erased: true });
      const { rows } = await owner.query(
        "select transition from control.oauth_audit_events where intent_id = $1 order by occurred_at", [intent.id]);
      assert.deepEqual(rows.map(({ transition }) => transition), ["started", "claimed", "completed"]);
    });

    await http.test("state, session, issuer, provider and registered callback substitutions leave the intent pending", async () => {
      const before = requests.length;
      const intent = await start();
      const query = params(intent);
      const invalidState = new URLSearchParams(query);
      invalidState.set("state", (intent.state[0] === "A" ? "B" : "A") + intent.state.slice(1));
      const invalidIssuer = new URLSearchParams(query);
      invalidIssuer.set("iss", "https://oauth.synthetic.invalid/");
      assert.equal((await callback(invalidState)).status, 400);
      assert.equal((await callback(query, { session: 4 })).status, 400);
      assert.equal((await callback(query, { session: 3 })).status, 400);
      assert.equal((await callback(query, { session: -1 })).status, 401);
      assert.equal((await callback(invalidIssuer)).status, 400);
      assert.equal((await send("/v1/oauth/facebook/callback?" + query)).status, 404);
      assert.equal((await callback(query, { headers: { Host: "elsewhere.invalid" } })).status, 400);
      assert.equal((await callback(query, { headers: { "X-Forwarded-Proto": "http" } })).status, 400);
      assert.equal((await callback(query, { method: "HEAD" })).status, 400);
      assert.deepEqual(await status(intent), { status: "pending", erased: false });
      assert.equal(requests.length, before);
      await owner.query("update control.auth_sessions set selected_workspace_id = $1 where token_digest = $2",
        [otherWorkspace, sessions[0]]);
      assert.equal((await callback(query)).status, 200);
    });

    await http.test("malformed, duplicate, conflicting and unexpected callback parameters fail closed", async () => {
      const intent = await start();
      const query = params(intent);
      for (const extra of ["&state=duplicate", "&iss=duplicate", "&code=duplicate", "&error=access_denied",
        "&redirect_uri=elsewhere", "&token_endpoint=http://127.0.0.1/token", "&return_to=elsewhere", "&", "&%63ode=duplicate"]) {
        assert.equal((await callback(query + extra)).status, 400);
      }
      query.delete("code");
      for (const malformed of ["", "&code=", "&code=%C0%AF", "&code=%", "&code=two+words", "&error=unknown",
        "&error=access_denied&error_description=ignored"]) {
        assert.equal((await callback(query + malformed)).status, 400);
      }
      assert.deepEqual(await status(intent), { status: "pending", erased: false });
    });

    await http.test("ambiguous exchange consumes the claim and keeps secrets out of responses, logs and audit", async () => {
      const intent = await start();
      const query = params(intent);
      const before = requests.length;
      const logs = [];
      const capture = (...values) => logs.push(values.join(" "));
      const spies = ["log", "info", "warn", "error"].map((method) => http.mock.method(console, method, capture));
      failExchange = true;
      try {
        const response = await callback(query);
        const replay = await callback(query);
        assert.equal(response.status, 400);
        assert.equal(replay.status, 400);
        assert.match(response.text, /Start a new authorization/);
        assert.equal(requests.length - before, 1);
        assert.deepEqual(await status(intent), { status: "failed", erased: true });
        const { rows } = await owner.query("select * from control.oauth_audit_events where intent_id = $1 order by occurred_at", [intent.id]);
        assert.deepEqual(rows.map(({ transition }) => transition), ["started", "claimed", "failed"]);
        const observable = JSON.stringify([response, replay, rows, logs]);
        for (const secret of [path + "?" + query, intent.state, query.get("code"), requests.at(-1).get("code_verifier"),
          accessToken, refreshToken, providerSecret]) {
          assert.ok(!observable.includes(secret), "exchange secret reached a public or audit boundary");
        }
      } finally {
        failExchange = false;
        for (const spy of spies) spy.mock.restore();
      }
    });

    await http.test("authorization revoked during transport prevents completion even after access returns", async () => {
      const intent = await start();
      const query = params(intent);
      const before = requests.length;
      checkClaim = async () => {
        assert.deepEqual(await status(intent), { status: "claimed", erased: true });
        await owner.query("update control.organization_memberships set revoked_at = clock_timestamp() where organization_id = $1 and actor_id = $2", [org, actor]);
      };
      try {
        const response = await callback(query);
        assert.equal(response.status, 400);
        assert.match(response.text, /Start a new authorization/);
        assert.deepEqual(await status(intent), { status: "claimed", erased: true });
      } finally {
        checkClaim = undefined;
        await owner.query("update control.organization_memberships set revoked_at = null where organization_id = $1 and actor_id = $2", [org, actor]);
      }
      assert.equal((await callback(query)).status, 400);
      assert.equal(requests.length - before, 1);
      assert.deepEqual(await status(intent), { status: "claimed", erased: true });
    });

    await http.test("a new key rejects restored state for exchange, denial and cancellation", async (restore) => {
      const intent = await start();
      const rotated = configureSyntheticOAuth({ ...configuration, OAUTH_SYNTHETIC_VERIFIER_KEY: randomBytes(32).toString("hex") },
        async () => { requests.push("unexpected transport"); throw new Error("Unexpected exchange"); });
      restore.after(() => rotated.store.close());
      const address = await listen(restore, createServer(createApp(async () => true, auth, undefined, undefined, undefined, rotated)));
      const before = requests.length;
      const query = params(intent);
      assert.equal((await callback(query, { address })).status, 400);
      query.delete("code");
      query.set("error", "access_denied");
      assert.equal((await callback(query, { address })).status, 400);
      assert.equal((await post("/v1/oauth/synthetic/cancel", { address, headers: { ...writeHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ state: intent.state }) })).status, 400);
      assert.equal(requests.length, before);
      assert.deepEqual(await status(intent), { status: "pending", erased: false });
    });

    await http.test("provider denial and authenticated cancellation erase the verifier and reject replay", async () => {
      const denied = await start();
      const query = params(denied);
      query.delete("code");
      query.set("error", "access_denied");
      const response = await callback(query);
      assert.equal(response.status, 200);
      assert.deepEqual(JSON.parse(response.text), { status: "denied" });
      assert.equal((await callback(query)).status, 400);
      assert.equal((await callback(params(denied))).status, 400);
      assert.deepEqual(await status(denied), { status: "cancelled", erased: true });
      const cancelled = await start();
      const cancel = (session, headers = writeHeaders) => post("/v1/oauth/synthetic/cancel", {
        session, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ state: cancelled.state }),
      });
      assert.equal((await cancel(0, {})).status, 403);
      assert.equal((await cancel(4)).status, 400);
      assert.equal((await cancel(0)).status, 204);
      assert.equal((await cancel(0)).status, 400);
      assert.equal((await callback(params(cancelled))).status, 400);
      assert.deepEqual(await status(cancelled), { status: "cancelled", erased: true });
    });

    await http.test("CSRF, missing sessions, viewers, other tenants and revoked or expired intents are rejected", async () => {
      assert.equal((await post(startPath(), { headers: { Origin: origin } })).status, 403);
      assert.equal((await post(startPath(), { session: -1 })).status, 401);
      assert.equal((await post(startPath(), { session: 2 })).status, 403);
      assert.equal((await post(startPath(otherOrg, otherWorkspace), { session: 3 })).status, 403);
      assert.equal((await post(startPath(org, workspace, "facebook"))).status, 404);
      const expired = await start();
      await owner.query("update control.oauth_transactions set expires_at = clock_timestamp() where id = $1", [expired.id]);
      assert.equal((await callback(params(expired))).status, 400);
      const revoked = await start();
      await owner.query("update control.organization_memberships set revoked_at = clock_timestamp() where organization_id = $1 and actor_id = $2", [org, actor]);
      try {
        assert.equal((await callback(params(revoked))).status, 400);
        assert.deepEqual(await status(revoked), { status: "pending", erased: false });
      } finally {
        await owner.query("update control.organization_memberships set revoked_at = null where organization_id = $1 and actor_id = $2", [org, actor]);
      }
    });

    await http.test("registered URI validation and production configuration and routing fail closed", async () => {
      for (const invalid of [redirectUri + "?", redirectUri + "/", redirectUri + "#x", redirectUri.replace("https:", "http:")]) {
        assert.throws(() => configureSyntheticOAuth({ ...configuration, OAUTH_SYNTHETIC_REDIRECT_URI: invalid }),
          { message: "Invalid environment variables: OAUTH_SYNTHETIC_REDIRECT_URI" });
      }
      assert.throws(() => configureSyntheticOAuth({ ...configuration, NODE_ENV: "production" }),
        { message: "Invalid environment variables: OAUTH_SYNTHETIC_VERIFIER_KEY" });
      process.env.NODE_ENV = "production";
      try {
        assert.throws(() => configureSyntheticOAuth(configuration),
          { message: "Invalid environment variables: OAUTH_SYNTHETIC_VERIFIER_KEY" });
        const address = await listen(http, createServer(createApp(async () => true, auth, undefined, undefined, undefined, oauth)));
        assert.equal((await post(startPath(), { address })).status, 404);
        assert.equal((await send(path, { address })).status, 404);
      } finally {
        process.env.NODE_ENV = "test";
      }
    });
  });
});
