/** Static provider metadata. No entry implies that an integration is operational. */
export const capabilities = ["account_discovery", "organic_publishing", "media_upload", "scheduling",
  "post_management", "analytics", "comments", "direct_messaging", "lead_retrieval", "advertising", "webhooks"] as const;
export type ProviderCapability = typeof capabilities[number];
export const providerIds = ["facebook", "instagram", "linkedin", "google_ads", "google_business_profile",
  "youtube", "whatsapp_business"] as const;
export type ProviderId = typeof providerIds[number];
export type ConnectionStatus = "pending" | "active" | "expired" | "revoked" | "disconnected" | "error";

export interface ProviderDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly accountTypes: readonly string[];
  readonly resourceTypes: readonly string[];
  readonly authentication: readonly ("oauth2" | "system_user")[];
  readonly capabilities: readonly ProviderCapability[];
  readonly configuration: readonly string[];
  readonly adapterVersion: number;
  readonly synthetic: boolean;
}

/** Adapters declare only implemented operations; domain services must additionally check connection grants. */
export interface ProviderAdapter {
  readonly providerId: string;
  readonly version: number;
  readonly implementedCapabilities: readonly ProviderCapability[];
}

const identifier = /^[a-z][a-z0-9_]{0,63}$/;
const capabilitySet = new Set<string>(capabilities);
function uniqueStrings(values: readonly string[], valid: (value: string) => boolean) {
  return Array.isArray(values) && Array.from(values).every((value) => typeof value === "string" && valid(value)) &&
    new Set(values).size === values.length;
}

export function createProviderRegistry(definitions: readonly ProviderDefinition[], environment: string) {
  const entries = new Map<string, Readonly<ProviderDefinition>>();
  const runtime = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process?.env?.NODE_ENV;
  for (const definition of definitions) {
    if (!definition || typeof definition.id !== "string" || !identifier.test(definition.id) ||
        typeof definition.displayName !== "string" || !definition.displayName.trim() || definition.displayName.length > 100 ||
        typeof definition.enabled !== "boolean" || typeof definition.synthetic !== "boolean" ||
        !Number.isSafeInteger(definition.adapterVersion) || definition.adapterVersion < 1 ||
        !uniqueStrings(definition.accountTypes, (value) => identifier.test(value)) ||
        !uniqueStrings(definition.resourceTypes, (value) => identifier.test(value)) ||
        !uniqueStrings(definition.authentication, (value) => value === "oauth2" || value === "system_user") ||
        !uniqueStrings(definition.capabilities, (value) => capabilitySet.has(value)) ||
        !uniqueStrings(definition.configuration, (value) => identifier.test(value)) ||
        (definition.id === "synthetic" && !definition.synthetic) ||
        (definition.synthetic && (environment !== "test" || runtime !== "test")) || entries.has(definition.id)) {
      throw new Error("Invalid provider registration.");
    }
    entries.set(definition.id, Object.freeze({ ...definition, accountTypes: Object.freeze([...definition.accountTypes]),
      resourceTypes: Object.freeze([...definition.resourceTypes]), authentication: Object.freeze([...definition.authentication]),
      capabilities: Object.freeze([...definition.capabilities]), configuration: Object.freeze([...definition.configuration]) }));
  }
  return {
    get(id: string) { const entry = entries.get(id); return entry?.enabled ? entry : undefined; },
    list() { return [...entries.values()]; },
    supports(id: string, adapter: ProviderAdapter, status: ConnectionStatus,
      grants: readonly ProviderCapability[], capability: ProviderCapability) {
      const entry = entries.get(id);
      return !!entry?.enabled && status === "active" && !!adapter && adapter.providerId === id && adapter.version === entry.adapterVersion &&
        capabilitySet.has(capability) && entry.capabilities.includes(capability) &&
        Array.isArray(adapter.implementedCapabilities) && adapter.implementedCapabilities.includes(capability) &&
        Array.isArray(grants) && grants.includes(capability);
    },
  };
}

const names: Record<ProviderId, string> = { facebook: "Facebook", instagram: "Instagram", linkedin: "LinkedIn",
  google_ads: "Google Ads", google_business_profile: "Google Business Profile", youtube: "YouTube",
  whatsapp_business: "WhatsApp Business" };
const metaResources: Partial<Record<ProviderId, Pick<ProviderDefinition, "accountTypes" | "resourceTypes">>> = {
  facebook: { accountTypes: ["page"], resourceTypes: ["page"] },
  instagram: { accountTypes: ["business", "creator"], resourceTypes: ["professional_account"] },
};
export const providerRegistry = createProviderRegistry(providerIds.map((id) => ({ id, displayName: names[id],
  enabled: false, accountTypes: [], resourceTypes: [], authentication: ["oauth2"], capabilities: [],
  configuration: [], adapterVersion: 1, synthetic: false, ...metaResources[id] })), "production");

const transitions: Record<ConnectionStatus, readonly ConnectionStatus[]> = {
  pending: ["active", "error", "disconnected"], active: ["expired", "revoked", "disconnected", "error"],
  expired: ["pending", "revoked", "disconnected"], revoked: ["disconnected"],
  disconnected: [], error: ["pending", "revoked", "disconnected"],
};
export function canTransitionConnection(from: ConnectionStatus, to: ConnectionStatus): boolean {
  return Object.hasOwn(transitions, from) && transitions[from].includes(to);
}
