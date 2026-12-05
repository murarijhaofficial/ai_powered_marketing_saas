import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("production Next.js serves the shell, a fresh CSP nonce, and web liveness", { timeout: 25_000 }, async (t) => {
  const API_ORIGIN = "https://api.example.test";
  const cwd = new URL("../../apps/web/", import.meta.url);
  const cli = fileURLToPath(new URL("node_modules/next/dist/bin/next", cwd));
  const child = spawn(process.execPath, [cli, "start", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd,
    env: { ...process.env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", API_ORIGIN },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });

  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  let port;
  for (let attempt = 0; attempt < 100; attempt++) {
    port = output.match(/Local:\s+http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
    if (port || child.exitCode !== null) break;
    await delay(100);
  }
  assert.ok(port, "Next.js did not publish a loopback port.");

  const base = `http://127.0.0.1:${port}`;
  async function readPage() {
    const response = await fetch(base, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const policy = response.headers.get("content-security-policy");
    assert.match(policy, /frame-ancestors 'none'/);
    assert.ok(policy.split("; ").includes(`connect-src 'self' ${API_ORIGIN}`));
    const nonce = policy.match(/'nonce-([^']+)'/)?.[1];
    assert.ok(nonce);
    const html = await response.text();
    assert.ok(html.includes(`nonce="${nonce}"`), "The policy nonce must appear in rendered scripts.");
    assert.match(html, /id="main-content"/);
    assert.match(html, /Checking your session/);
    assert.match(html, /href="\/health\/live"/);
    return nonce;
  }

  assert.notEqual(await readPage(), await readPage());
  for (const mode of ["register", "forgot-password", "reset-password", "verify-email", "accept-invitation"]) {
    const response = await fetch(base + "/account/" + mode, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(await response.text(), /id="main-content"/);
  }
  for (const section of ["organization", "workspaces", "account"]) {
    const response = await fetch(base + "/settings/" + section, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.match(await response.text(), /Checking your session/);
  }
  const health = await fetch(base + "/health/live", { signal: AbortSignal.timeout(5_000) });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.deepEqual(await health.json(), { service: "web", status: "ok" });
});
