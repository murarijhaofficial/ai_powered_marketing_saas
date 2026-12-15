export type HealthResponse =
  | { service: "api" | "web" | "worker"; status: "ok" }
  | { service: "api" | "worker"; status: "ready" | "unavailable" };

export interface ApiError {
  error: {
    code: "NOT_FOUND" | "INTERNAL_ERROR" | "INVALID_REQUEST" | "INVALID_CREDENTIALS" |
      "UNAUTHENTICATED" | "CSRF_REJECTED" | "RATE_LIMITED" | "FORBIDDEN" | "IDEMPOTENCY_CONFLICT" |
      "LAST_OWNER" | "PROVISIONING_UNAVAILABLE" | "SERVICE_UNAVAILABLE";
    message: string;
    requestId: string;
  };
}

export const healthHeaders = { "Cache-Control": "no-store" } as const;

export { parseJob, probeJobType } from "./jobs.ts";
export type { JobPayloads, JobType, RegisteredJob } from "./jobs.ts";
export { parseEvent, workspaceSettingsRemoved } from "./events.ts";
export type { EventType, RegisteredEvent } from "./events.ts";
export {
  parseSyntheticWebhook, parseWebhookWork, syntheticEventType, syntheticProvider, webhookIdentifier, webhookJobType, webhookReceived,
} from "./webhooks.ts";
export type { VerifiedWebhook, WebhookResource, WebhookWork } from "./webhooks.ts";
export { capabilities, providerIds, providerRegistry, createProviderRegistry, canTransitionConnection } from "./providers.ts";
export type { ConnectionStatus, ProviderAdapter, ProviderCapability, ProviderDefinition, ProviderId } from "./providers.ts";
export { hasMetaCapabilityPermissions, metaCapabilityPermissions } from "./meta-provider.ts";
