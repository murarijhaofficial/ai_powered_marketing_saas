import { createHmac } from "node:crypto";
import { DatabaseFailure } from "@marketing/db";
import type { TenantManagement } from "@marketing/db";
import type { Request, Response, Router } from "express";
import { newOpaqueToken, readEmail, readTokenDigest } from "./auth-crypto.ts";
import { error, jsonBody, requestId } from "./http-security.ts";
import type { TransactionalEmail } from "./transactional-email.ts";
import { page, readField, readId } from "./tenant-input.ts";

export function readInvitation(body: unknown, workspace: boolean) {
  if (!body || typeof body !== "object" || Object.keys(body).length !== 2 ||
      !("email" in body) || !("role" in body)) return null;
  const email = readEmail(body.email);
  const role = body.role;
  if (!email) return null;
  if (workspace) return role === "editor" || role === "viewer" ? { email, role } as const : null;
  return role === "admin" || role === "member" ? { email, role } as const : null;
}

function scope(request: Request) {
  const organizationId = readId(request.params.organizationId);
  const workspaceId = readId(request.params.workspaceId);
  if (!organizationId || (request.params.workspaceId !== undefined && !workspaceId)) return null;
  return { organizationId, workspaceId };
}

function rateLimited(response: Response) {
  response.set("Retry-After", "900");
  error(response, 429, "RATE_LIMITED", "Try again later.");
}

export function addOnboardingRoutes(
  router: Router, store: TenantManagement["onboarding"], rateLimitKey: string, organization: string, workspace: string,
  digest: (response: Response) => string, listCursor: (request: Request) => string | null | undefined,
  invalid: (response: Response) => void, delivery?: TransactionalEmail,
) {
  const rateKey = Buffer.from(rateLimitKey, "hex");

  function attempt(request: Request, action: "send" | "accept") {
    const address = request.ip ?? request.socket.remoteAddress ?? "unknown";
    return store.allowAttempt(createHmac("sha256", rateKey).update(`invitation:${action}:ip:${address}`).digest("hex"));
  }

  function send(resend: boolean) {
    return async (request: Request, response: Response) => {
      const target = scope(request);
      if (!target) return invalid(response);
      const id = resend ? readId(request.params.inviteId) : null;
      const input = resend ? id && { id } : request.is("application/json") && readInvitation(request.body, !!target.workspaceId);
      if (!input) return invalid(response);
      if (!delivery) throw new DatabaseFailure("unavailable");
      if (!await attempt(request, "send")) return rateLimited(response);
      const token = newOpaqueToken();
      const result = await store.issue(digest(response), target, input, token.digest, requestId(response));
      if (result.status === "limited") return rateLimited(response);
      if (result.status === "deliver") {
        try {
          await delivery.deliver({
            type: "invitation", ...target, id: result.id, email: result.email, expiresAt: result.expiresAt, token: token.token,
          });
        } catch {
          // The database has committed the digest. A later controlled resend rotates it.
          throw new DatabaseFailure("unavailable");
        }
      }
      response.status(202).json({ status: "accepted" });
    };
  }

  for (const path of [organization, workspace]) {
    router.get(path + "/memberships", async (request, response) => {
      const target = scope(request);
      const after = listCursor(request);
      if (!target || after === undefined) return invalid(response);
      response.json(page(await store.listMemberships(digest(response), target, after)));
    });
    const invitations = path + "/invitations";
    router.get(invitations, async (request, response) => {
      const target = scope(request);
      const after = listCursor(request);
      if (!target || after === undefined) return invalid(response);
      response.json(page(await store.listInvitations(digest(response), target, after)));
    });
    router.post(invitations, jsonBody, send(false));
    router.post(invitations + "/:inviteId/resend", send(true));
    router.post(invitations + "/:inviteId/revoke", async (request, response) => {
      const target = scope(request);
      const id = readId(request.params.inviteId);
      if (!target || !id) return invalid(response);
      await store.revoke(digest(response), target, id, requestId(response));
      response.status(204).end();
    });
  }

  router.patch(workspace + "/memberships/:actorId", jsonBody, async (request, response) => {
    const target = scope(request);
    const actor = readId(request.params.actorId);
    const role = readField(request.body, "role");
    if (!target || !actor || (role !== "editor" && role !== "viewer" && role !== null) ||
        !request.is("application/json")) return invalid(response);
    await store.changeWorkspaceMembership(digest(response), target, actor, role, requestId(response));
    response.status(204).end();
  });

  router.post("/invitations/accept", jsonBody, async (request, response) => {
    const token = readTokenDigest(readField(request.body, "token"));
    if (!token || !request.is("application/json")) return invalid(response);
    if (!await attempt(request, "accept")) return rateLimited(response);
    if (await store.accept(digest(response), token, requestId(response))) response.status(204).end();
    else error(response, 404, "NOT_FOUND", "Invitation unavailable.");
  });
}
