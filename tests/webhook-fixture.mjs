import { createHmac, randomUUID } from "node:crypto";

export function event(overrides = {}) {
  return {
    account: "test-account", resource: "first", eventId: randomUUID(),
    type: "synthetic.probe", version: 1, result: "success", delayMs: 0, ...overrides,
  };
}

export function signed(secret, method, body, timestamp = String(Math.floor(Date.now() / 1000))) {
  return {
    "X-Webhook-Timestamp": timestamp,
    "X-Webhook-Signature": createHmac("sha256", Buffer.from(secret, "hex"))
      .update("synthetic:" + method + ":" + timestamp + ":").update(body).digest("hex"),
  };
}

export function send(base, secret, body, { provider = "synthetic", headers = {}, ...options } = {}) {
  return fetch(base + "/v1/webhooks/" + provider, {
    method: "POST", body, headers: { "Content-Type": "application/json", ...signed(secret, "POST", body), ...headers },
    ...options,
  });
}
