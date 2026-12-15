import { metaOAuthContract } from "../../packages/config/dist/index.js";
import { hasMetaCapabilityPermissions } from "../../packages/contracts/dist/index.js";
import { readFixtureJson } from "../../packages/db/dist/oauth-token-exchange.js";

export const graphRoot = "https://meta-graph.fixture.invalid/" + metaOAuthContract.graphVersion;
const pageList = graphRoot + "/me/accounts?fields=id,tasks,access_token";
const pageDetail = (id) => graphRoot + "/" + id + "?fields=id,instagram_business_account,ppa_complete";
const maxPages = 8;
const knownTasks = new Set(["ANALYZE", "ADVERTISE", "CREATE_CONTENT", "MANAGE", "MESSAGING", "MODERATE"]);
const validId = (value) => typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value);
const exact = (value, fields) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));

function parseJson(body) {
  let fields = 0;
  const result = JSON.parse(body, (_key, value) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) fields += Object.keys(value).length;
    return value;
  });
  // Count JSON member names before parsing collapses duplicate keys, including escaped spellings.
  const names = [...body.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/gu)].filter((match) => match[1]);
  return names.length === fields ? result : null;
}

function validPage(page) {
  return exact(page, ["id", "tasks", "access_token"]) && validId(page.id) &&
    (page.access_token === null || (typeof page.access_token === "string" &&
      /^fixture-page-[A-Za-z0-9_-]{1,64}$/.test(page.access_token))) &&
    Array.isArray(page.tasks) && page.tasks.length > 0 && page.tasks.length <= knownTasks.size &&
    new Set(page.tasks).size === page.tasks.length && page.tasks.every((task) => knownTasks.has(task));
}

function validLink(link) {
  return link === null || (exact(link, ["id", "account_type"]) && validId(link.id) &&
    ["BUSINESS", "CREATOR", "PERSONAL"].includes(link.account_type));
}

// Trusted workspace and granular grant evidence is fixture configuration, never callback input.
export function createFixtureDiscovery({ organizationId, workspaceId, assetGrants, pages, details, onRead },
  requested, approved) {
  if (process.env.NODE_ENV !== "test") throw new Error("Meta discovery requires test mode");
  const grants = new Map(assetGrants.map(({ pageId, instagramId, permissions }) => [
    pageId, { instagramId, permissions: new Set(permissions) },
  ]));
  if (grants.size !== assetGrants.length) throw new Error("Duplicate Meta fixture asset grant");
  const responses = new Map([[pageList, JSON.stringify(pages)]]);
  for (const [id, detail] of Object.entries(details)) {
    if (!validId(id)) throw new Error("Invalid Meta fixture Page ID");
    responses.set(pageDetail(id), JSON.stringify(detail));
  }

  return async (grant, scope, signal) => {
    if (process.env.NODE_ENV !== "test" || scope.organizationId !== organizationId ||
        scope.workspaceId !== workspaceId || grant.accessToken !== "fixture-access") return null;

    async function read(url) {
      if (signal.aborted || process.env.NODE_ENV !== "test" || !responses.has(url)) return null;
      const request = { url, method: "GET", redirect: "error", signal };
      const response = await onRead?.(request) ?? new Response(responses.get(url), {
        headers: { "Content-Type": "application/json" },
      });
      return readFixtureJson(response, url, signal, parseJson);
    }

    const roster = await read(pageList);
    // The bounded fixture has no pagination. Reject partial lists or provider-supplied continuations.
    if (!exact(roster, ["data"]) || !Array.isArray(roster.data) || roster.data.length > maxPages ||
        !roster.data.every(validPage) || new Set(roster.data.map(({ id }) => id)).size !== roster.data.length) return null;

    const assets = [];
    const linkedIds = new Set();
    for (const page of roster.data) {
      const asset = grants.get(page.id);
      if (!asset) return null;
      const evidence = { requested, approved, granted: new Set(grant.scopes.filter((scope) => asset.permissions.has(scope))) };
      const eligible = (provider, capability) => hasMetaCapabilityPermissions(provider, capability, evidence);
      if (!eligible("facebook", "account_discovery")) return null;
      const hasPageToken = page.access_token !== null;
      const canCreate = page.tasks.includes("CREATE_CONTENT");
      const canAnalyze = page.tasks.includes("ANALYZE");
      assets.push({ provider: "facebook", id: page.id, capabilities: {
        account_discovery: true,
        organic_publishing: hasPageToken && canCreate && eligible("facebook", "organic_publishing"),
        analytics: hasPageToken && canAnalyze && eligible("facebook", "analytics"),
      } });

      if (!eligible("instagram", "account_discovery")) continue;
      const detail = await read(pageDetail(page.id));
      if (!exact(detail, ["id", "instagram_business_account", "ppa_complete"]) ||
          detail.id !== page.id || typeof detail.ppa_complete !== "boolean" ||
          !validLink(detail.instagram_business_account)) return null;
      const link = detail.instagram_business_account;
      if ((link?.id ?? null) !== asset.instagramId || (link && linkedIds.has(link.id))) return null;
      if (link) linkedIds.add(link.id);
      if (!link || link.account_type === "PERSONAL") continue;
      assets.push({ provider: "instagram", id: link.id, pageId: page.id, accountType: link.account_type,
        capabilities: {
          account_discovery: true,
          organic_publishing: hasPageToken && canCreate && detail.ppa_complete &&
            eligible("instagram", "organic_publishing"),
          analytics: canAnalyze && eligible("instagram", "analytics"),
        },
      });
    }
    return { assets };
  };
}
