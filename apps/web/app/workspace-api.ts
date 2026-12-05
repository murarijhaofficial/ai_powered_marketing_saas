export type Organization = { id: string; name: string; role: "owner" | "admin" | "member" };
export type Workspace = { id: string; organizationId: string; name: string };
export type OrganizationRole = Organization["role"];
export type WorkspaceRole = "editor" | "viewer";
export type InvitationRole = Exclude<OrganizationRole, "owner"> | WorkspaceRole;
export type Membership = { id: string; role: OrganizationRole | WorkspaceRole };
export type Invitation = {
  id: string;
  email: string;
  role: InvitationRole;
  expiresAt: string;
  sendCount: number;
  status: "pending" | "expired" | "accepted" | "revoked";
};
type Page<T> = { items: T[]; nextCursor: string | null };

export class RequestError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly code: string | undefined;

  constructor(status: number, retryAfter: string | null, code?: string) {
    super("The API request failed.");
    this.status = status;
    this.retryAfter = retryAfter;
    this.code = code;
  }
}

export function createWorkspaceApi(origin: string) {
  async function request(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    if (options.method === "POST" || options.method === "PATCH") headers.set("X-CSRF-Protection", "1");
    if (options.body) headers.set("Content-Type", "application/json");
    const response = await fetch(origin + "/v1" + path, {
      ...options,
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])]),
      headers,
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      const code: unknown = detail?.error?.code;
      throw new RequestError(response.status, response.headers.get("Retry-After"), typeof code === "string" ? code : undefined);
    }
    return response;
  }

  async function read<T>(path: string, options: RequestInit): Promise<T> {
    return (await request(path, options)).json();
  }

  async function list<T>(path: string, signal: AbortSignal | null = null): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<T> = await read(path + (cursor ? "?after=" + encodeURIComponent(cursor) : ""), { signal });
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }

  function workspacePath(organizationId: string) {
    return scopePath(organizationId) + "/workspaces";
  }

  function scopePath(organizationId: string, workspaceId?: string) {
    const organization = "/organizations/" + encodeURIComponent(organizationId);
    return workspaceId ? organization + "/workspaces/" + encodeURIComponent(workspaceId) : organization;
  }

  function patch(body: object): RequestInit {
    return { method: "PATCH", body: JSON.stringify(body) };
  }

  function post(body?: object, key?: string): RequestInit {
    return {
      method: "POST",
      ...(body && { body: JSON.stringify(body) }),
      ...(key && { headers: { "Idempotency-Key": key } }),
    };
  }

  return {
    session: (signal: AbortSignal | null = null) => read<{ actorId: string }>("/auth/session", { signal }),
    login: (email: string, password: string) => request("/auth/login", post({ email, password })),
    register: (email: string, password: string) => request("/auth/register", post({ email, password })),
    requestVerification: () => request("/auth/verification/request", post()),
    verifyEmail: (token: string) => request("/auth/verify-email", post({ token })),
    forgotPassword: (email: string) => request("/auth/forgot-password", post({ email })),
    resetPassword: (token: string, password: string) => request("/auth/reset-password", post({ token, password })),
    logout: () => request("/auth/logout", { method: "POST" }),
    logoutAll: () => request("/auth/logout-all", post()),
    acceptInvitation: (token: string) => request("/invitations/accept", post({ token })),
    organizations: (signal?: AbortSignal) => list<Organization>("/organizations", signal),
    createOrganization: (name: string, key: string) => read<Organization>("/organizations", post({ name }, key)),
    workspaces: (organizationId: string, signal?: AbortSignal) => list<Workspace>(workspacePath(organizationId), signal),
    createWorkspace: (organizationId: string, name: string, key: string) =>
      read<Workspace>(workspacePath(organizationId), post({ name }, key)),
    renameOrganization: (organizationId: string, name: string) =>
      read<Organization>(scopePath(organizationId), patch({ name })),
    renameWorkspace: (organizationId: string, workspaceId: string, name: string) =>
      read<Workspace>(scopePath(organizationId, workspaceId), patch({ name })),
    team(organizationId: string, workspaceId?: string) {
      const scope = scopePath(organizationId, workspaceId);
      return {
        memberships: (signal: AbortSignal) => list<Membership>(scope + "/memberships", signal),
        invitations: (signal: AbortSignal) => list<Invitation>(scope + "/invitations", signal),
        changeRole: (id: string, role: Membership["role"] | null) =>
          request(scope + "/memberships/" + encodeURIComponent(id), patch({ role })),
        invite: (email: string, role: InvitationRole) => request(scope + "/invitations", post({ email, role })),
        invitationAction: (id: string, action: "resend" | "revoke") =>
          request(scope + "/invitations/" + encodeURIComponent(id) + "/" + action, post()),
      };
    },
    context: (signal: AbortSignal | null = null) => read<{ workspace: Workspace | null }>("/workspace-context", { signal }),
    select: (organizationId: string, workspaceId: string) => read<Workspace>(
      workspacePath(organizationId) + "/" + encodeURIComponent(workspaceId) + "/switch", { method: "POST" },
    ),
  };
}

export type WorkspaceApi = ReturnType<typeof createWorkspaceApi>;
