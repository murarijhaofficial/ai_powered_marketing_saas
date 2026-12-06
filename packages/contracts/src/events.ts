import { parseWebhookWork, webhookReceived } from "./webhooks.ts";
import type { WebhookWork } from "./webhooks.ts";

export const workspaceSettingsRemoved = "workspace.settings.removed";

type EventPayloads = { [workspaceSettingsRemoved]: Record<string, never>; [webhookReceived]: WebhookWork };
export type EventType = keyof EventPayloads;
export type RegisteredEvent = { [T in EventType]: { type: T; version: number; payload: EventPayloads[T] } }[EventType];

export function parseEvent(type: string, version: number, payload: unknown): RegisteredEvent | null {
  if (type === webhookReceived) {
    const parsed = parseWebhookWork(version, payload);
    return parsed && { type, version, payload: parsed };
  }
  if (type !== workspaceSettingsRemoved || version !== 1 || payload === null || typeof payload !== "object" ||
      Object.getPrototypeOf(payload) !== Object.prototype || Reflect.ownKeys(payload).length !== 0) return null;
  return { type, version, payload: {} };
}
