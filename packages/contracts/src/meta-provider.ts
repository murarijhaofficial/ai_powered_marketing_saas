const facebookPermissions = Object.freeze({
  account_discovery: Object.freeze(["pages_show_list"]),
  organic_publishing: Object.freeze(["pages_show_list", "pages_read_engagement", "pages_manage_posts"]),
  analytics: Object.freeze(["pages_show_list", "pages_read_engagement", "read_insights"]),
});

const instagramDiscovery = ["pages_show_list", "pages_read_engagement", "instagram_basic"] as const;
const instagramPermissions = Object.freeze({
  account_discovery: Object.freeze(instagramDiscovery),
  organic_publishing: Object.freeze([...instagramDiscovery, "instagram_content_publish"]),
  analytics: Object.freeze([...instagramDiscovery, "instagram_manage_insights"]),
});

// Cumulative permissions for the Facebook Login for Business user-token flow.
export const metaCapabilityPermissions = Object.freeze({ facebook: facebookPermissions, instagram: instagramPermissions });
type MetaProviderId = keyof typeof metaCapabilityPermissions;
type MetaCapability = keyof typeof facebookPermissions;

/** Permission eligibility only. Resource grants, Page tasks and registry authorization are separate checks. */
export function hasMetaCapabilityPermissions(provider: MetaProviderId, capability: MetaCapability, evidence: {
  readonly requested: ReadonlySet<string>;
  readonly granted: ReadonlySet<string>;
  readonly approved: ReadonlySet<string>;
}): boolean {
  const permissions = metaCapabilityPermissions[provider]?.[capability];
  return Array.isArray(permissions) && permissions.every((permission: string) =>
    evidence.requested.has(permission) && evidence.granted.has(permission) && evidence.approved.has(permission));
}
