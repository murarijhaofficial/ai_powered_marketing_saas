export const webhookReceived = "webhook.received";
export const webhookJobType = "webhook.process";
export const syntheticProvider = "synthetic";
export const syntheticEventType = "synthetic.probe";

export const webhookIdentifier = /^[A-Za-z0-9_-]{1,80}$/;
export const webhookUuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export type WebhookResource = { provider: string; account: string; resource: string };
export type WebhookWork = {
  bindingId: string;
  result: "success" | "retry" | "permanent";
  delayMs: number;
};
export type VerifiedWebhook = WebhookResource & {
  eventId: string;
  eventType: typeof syntheticEventType;
  version: 1;
  digest: string;
  payload: Omit<WebhookWork, "bindingId">;
};

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && webhookIdentifier.test(value);
}

function probe(result: unknown, delayMs: unknown): VerifiedWebhook["payload"] | null {
  if (result !== "success" && result !== "retry" && result !== "permanent") return null;
  if (typeof delayMs !== "number" || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30_000) return null;
  return { result, delayMs };
}

export function parseSyntheticWebhook(value: unknown, digest: string): VerifiedWebhook | null {
  if (!fields(value, ["account", "resource", "eventId", "type", "version", "result", "delayMs"])) return null;
  const { account, resource, eventId, type, version } = value;
  if (!identifier(account) || !identifier(resource) || !identifier(eventId) ||
      type !== syntheticEventType || version !== 1) return null;
  const payload = probe(value.result, value.delayMs);
  return payload && { provider: syntheticProvider, account, resource, eventId, eventType: type, version, digest, payload };
}

export function parseWebhookWork(version: number, value: unknown): WebhookWork | null {
  if (version !== 1 || !fields(value, ["bindingId", "result", "delayMs"]) ||
      typeof value.bindingId !== "string" || !webhookUuid.test(value.bindingId)) return null;
  const payload = probe(value.result, value.delayMs);
  return payload && { bindingId: value.bindingId, ...payload };
}
