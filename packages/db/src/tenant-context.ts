import { failure } from "./errors.ts";

declare const tenantContextBrand: unique symbol;
export type TenantContext = { readonly [tenantContextBrand]: true };
export interface WorkspaceScope {
  readonly actorId: string;
  readonly organizationId: string;
  readonly workspaceId: string;
}

const scopes = new WeakMap<TenantContext, WorkspaceScope>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function canonicalId(value: unknown): string {
  if (typeof value !== "string" || !uuid.test(value) || value === "00000000-0000-0000-0000-000000000000") {
    throw failure("tenant_context");
  }
  return value.toLowerCase();
}

export function canonicalWorkspaceTarget(scope: Omit<WorkspaceScope, "actorId">) {
  if (!scope) throw failure("tenant_context");
  return {
    organizationId: canonicalId(scope.organizationId),
    workspaceId: canonicalId(scope.workspaceId),
  };
}

export function canonicalWorkspaceScope(scope: WorkspaceScope): WorkspaceScope {
  return { ...canonicalWorkspaceTarget(scope), actorId: canonicalId(scope.actorId) };
}

/** Call only after server-side authentication and authorization of this exact workspace. */
export function tenantContextFromAuthorization(authorized: WorkspaceScope): TenantContext {
  const scope = canonicalWorkspaceScope(authorized);
  const context = Object.freeze({}) as TenantContext;
  scopes.set(context, scope);
  return context;
}

export function authorizedScope(context: TenantContext): WorkspaceScope {
  const scope = scopes.get(context);
  if (!scope) throw failure("tenant_context");
  return scope;
}
