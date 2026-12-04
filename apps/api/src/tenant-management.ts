import type { ApiError } from "@marketing/contracts";
import { databaseError } from "@marketing/db";
import type { DatabaseFailure, TenantManagement } from "@marketing/db";
import express from "express";
import type { ErrorRequestHandler, Request, Response, Router } from "express";
import { readSessionDigest } from "./auth-crypto.ts";
import {
  browserAccess, error, handleBodyError, jsonBody, rateLimitBuckets, rateLimited, requestId, unauthenticated,
} from "./http-security.ts";
import { page, readId, readMembershipRole, readName } from "./tenant-input.ts";
import type { AuthOptions } from "./auth.ts";
import type { TransactionalEmail } from "./transactional-email.ts";
import { addOnboardingRoutes } from "./onboarding.ts";

const errorResponses: Partial<Record<DatabaseFailure["category"], [number, ApiError["error"]["code"], string]>> = {
  unauthenticated: [401, "UNAUTHENTICATED", "Sign in to continue."],
  not_found: [404, "NOT_FOUND", "Resource not found."],
  unknown_tenant: [404, "NOT_FOUND", "Resource not found."],
  permission: [404, "NOT_FOUND", "Resource not found."],
  forbidden: [403, "FORBIDDEN", "You do not have permission for this action."],
  idempotency_conflict: [409, "IDEMPOTENCY_CONFLICT", "The key was already used with a different request."],
  last_owner: [409, "LAST_OWNER", "The organization requires an active owner."],
  provisioning_unavailable: [503, "PROVISIONING_UNAVAILABLE", "Provisioning is unavailable. Retry using the same idempotency key."],
};
const unavailable = ["connection", "timeout", "conflict", "schema_version", "stale_route", "unavailable", "read_only", "configuration"];

function invalid(response: Response) {
  error(response, 400, "INVALID_REQUEST", "Provide valid IDs, request fields and headers.");
}

function target(request: Request) {
  const organizationId = readId(request.params.organizationId);
  const workspaceId = readId(request.params.workspaceId);
  return organizationId && workspaceId ? { organizationId, workspaceId } : null;
}

function listCursor(request: Request) {
  const { after } = request.query;
  if (Object.keys(request.query).some((key) => key !== "after")) return undefined;
  if (after === undefined) return null;
  return readId(after) ?? undefined;
}

function digest(response: Response): string {
  return response.locals.sessionDigest as string;
}

export function createTenantManagementRouter({ config, store: auth }: AuthOptions, store: TenantManagement,
  delivery?: TransactionalEmail): Router {
  const router = express.Router({ caseSensitive: true, strict: true });
  const buckets = rateLimitBuckets(config.AUTH_RATE_LIMIT_KEY);
  router.use(["/organizations", "/workspace-context", "/invitations"], browserAccess(config.AUTH_ORIGIN,
    "GET, POST, PATCH", "Idempotency-Key"),
    (request, response, next) => {
      const sessionDigest = readSessionDigest(request.headers.cookie);
      if (!sessionDigest) return unauthenticated(response);
      response.locals.sessionDigest = sessionDigest;
      next();
    });

  const organization = "/organizations/:organizationId";
  const workspaces = organization + "/workspaces";
  const workspace = workspaces + "/:workspaceId";
  addOnboardingRoutes(router, store.onboarding, config.AUTH_RATE_LIMIT_KEY, organization, workspace, digest,
    listCursor, invalid, delivery);

  async function allowProvision(request: Request, response: Response, scope: "organization" | "workspace") {
    const actor = await auth.actor(digest(response));
    if (!actor) {
      unauthenticated(response);
      return false;
    }
    const action = `provision:${scope}`;
    const allowed = await auth.allowAttempt(buckets.address(action, request), buckets.subject(action, `actor:${actor}`),
      scope === "organization" ? 10 : 30);
    if (!allowed) rateLimited(response);
    return allowed;
  }

  router.get("/organizations", async (request, response) => {
    const after = listCursor(request);
    if (after === undefined) return invalid(response);
    response.json(page(await store.listOrganizations(digest(response), after)));
  });
  router.post("/organizations", jsonBody, async (request, response) => {
    const key = readId(request.get("Idempotency-Key"));
    const name = readName(request.body);
    if (!key || !name || !request.is("application/json")) return invalid(response);
    if (!await allowProvision(request, response, "organization")) return;
    const created = await store.createOrganization(digest(response), key, name, requestId(response));
    response.location("/v1/organizations/" + created.id).status(201).json(created);
  });
  router.get(organization, async (request, response) => {
    const id = readId(request.params.organizationId);
    if (!id) return invalid(response);
    response.json(await store.getOrganization(digest(response), id));
  });
  router.patch(organization, jsonBody, async (request, response) => {
    const id = readId(request.params.organizationId);
    const name = readName(request.body);
    if (!id || !name || !request.is("application/json")) return invalid(response);
    response.json(await store.renameOrganization(digest(response), id, name, requestId(response)));
  });
  router.patch(organization + "/memberships/:actorId", jsonBody, async (request, response) => {
    const organizationId = readId(request.params.organizationId);
    const actorId = readId(request.params.actorId);
    const role = readMembershipRole(request.body);
    if (!organizationId || !actorId || role === undefined || !request.is("application/json")) return invalid(response);
    await store.changeMembership(digest(response), organizationId, actorId, role, requestId(response));
    response.status(204).end();
  });
  router.get(workspaces, async (request, response) => {
    const id = readId(request.params.organizationId);
    const after = listCursor(request);
    if (!id || after === undefined) return invalid(response);
    response.json(page(await store.listWorkspaces(digest(response), id, after)));
  });
  router.post(workspaces, jsonBody, async (request, response) => {
    const id = readId(request.params.organizationId);
    const key = readId(request.get("Idempotency-Key"));
    const name = readName(request.body);
    if (!id || !key || !name || !request.is("application/json")) return invalid(response);
    if (!await allowProvision(request, response, "workspace")) return;
    const created = await store.createWorkspace(digest(response), id, key, name, requestId(response));
    response.location("/v1/organizations/" + id + "/workspaces/" + created.id).status(201).json(created);
  });
  router.get(workspace, async (request, response) => {
    const scope = target(request);
    if (!scope) return invalid(response);
    response.json(await store.getWorkspace(digest(response), scope));
  });
  router.patch(workspace, jsonBody, async (request, response) => {
    const scope = target(request);
    const name = readName(request.body);
    if (!scope || !name || !request.is("application/json")) return invalid(response);
    response.json(await store.renameWorkspace(digest(response), scope, name, requestId(response)));
  });
  router.post(workspace + "/switch", async (request, response) => {
    const scope = target(request);
    if (!scope) return invalid(response);
    response.json(await store.switchWorkspace(digest(response), scope, requestId(response)));
  });
  router.get("/workspace-context", async (_request, response) => {
    response.json({ workspace: await store.selectedWorkspace(digest(response)) });
  });

  const handleDatabaseError: ErrorRequestHandler = (cause: unknown, _request, response, next) => {
    const { category } = databaseError(cause);
    const mapped = errorResponses[category] ?? (unavailable.includes(category)
      ? [503, "SERVICE_UNAVAILABLE", "The service is unavailable. Try again shortly."] as const : undefined);
    if (!mapped) return next(cause);
    const [status, code, message] = mapped;
    if (status === 503) response.set("Retry-After", "2");
    error(response, status, code, message);
  };
  router.use(handleBodyError, handleDatabaseError);
  return router;
}
