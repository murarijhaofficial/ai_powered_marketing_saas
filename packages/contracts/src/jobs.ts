import { parseWebhookWork, webhookJobType } from "./webhooks.ts";
import type { WebhookWork } from "./webhooks.ts";

export const probeJobType = "internal.probe";

export type ProbePayload = {
  result: "success" | "retry" | "permanent";
  delayMs: number;
};

export type JobPayloads = { [probeJobType]: ProbePayload; [webhookJobType]: WebhookWork };
export type JobType = keyof JobPayloads;

const registry = {
  [probeJobType]: {
    version: 1,
    parse(value: unknown): ProbePayload | null {
      if (value === null || typeof value !== "object" || Object.keys(value).length !== 2 ||
          !("result" in value) || !("delayMs" in value)) return null;
      const { result, delayMs } = value;
      if (result !== "success" && result !== "retry" && result !== "permanent") return null;
      if (typeof delayMs !== "number" || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > 30_000) return null;
      return { result, delayMs };
    },
  },
};

export type RegisteredJob = { [T in JobType]: { type: T; version: number; payload: JobPayloads[T] } }[JobType];

export function parseJob(type: string, version: number, payload: unknown): RegisteredJob | null {
  if (type === webhookJobType) {
    const parsed = parseWebhookWork(version, payload);
    return parsed && { type, version, payload: parsed };
  }
  if (type !== probeJobType || version !== registry[probeJobType].version) return null;
  const parsed = registry[probeJobType].parse(payload);
  return parsed && { type, version, payload: parsed };
}
