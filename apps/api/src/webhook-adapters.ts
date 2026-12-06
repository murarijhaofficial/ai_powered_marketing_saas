import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { parseSyntheticWebhook, syntheticProvider, webhookIdentifier } from "@marketing/contracts";
import type { VerifiedWebhook } from "@marketing/contracts";

type Headers = { timestamp: string | undefined; signature: string | undefined };

export type WebhookAdapter = {
  id: string;
  verify: (body: Buffer, headers: Headers) => boolean;
  parse: (body: Buffer) => VerifiedWebhook | null;
  challenge?: (value: string, headers: Headers) => boolean;
};

export function syntheticWebhookAdapter(secret: string, now = Date.now): WebhookAdapter {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid synthetic webhook secret.");
  const key = Buffer.from(secret, "hex");
  function verify(method: "POST" | "GET", body: Buffer, { timestamp, signature }: Headers) {
    if (!timestamp || !/^[1-9][0-9]{9}$/.test(timestamp) || !signature || !/^[a-f0-9]{64}$/.test(signature)) return false;
    if (Math.abs(Math.floor(now() / 1000) - Number(timestamp)) > 300) return false;
    const expected = createHmac("sha256", key).update("synthetic:" + method + ":" + timestamp + ":").update(body).digest();
    return timingSafeEqual(expected, Buffer.from(signature, "hex"));
  }

  return {
    id: syntheticProvider,
    verify: (body, headers) => verify("POST", body, headers),
    parse(body) {
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
        return parseSyntheticWebhook(JSON.parse(decoded) as unknown, createHash("sha256").update(body).digest("hex"));
      } catch {
        return null;
      }
    },
    challenge: (value, headers) => webhookIdentifier.test(value) && verify("GET", Buffer.from(value), headers),
  };
}
