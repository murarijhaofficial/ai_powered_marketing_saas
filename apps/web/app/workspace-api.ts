export type Organization = { id: string; name: string; role: "owner" | "admin" | "member" };
export type Workspace = { id: string; organizationId: string; name: string };
type Page<T> = { items: T[]; nextCursor: string | null };

export class RequestError extends Error {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(status: number, retryAfter: string | null) {
    super("The workspace API request failed.");
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function createWorkspaceApi(origin: string) {
  async function request(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers);
    if (options.method === "POST") headers.set("X-CSRF-Protection", "1");
    if (options.body) headers.set("Content-Type", "application/json");
    const response = await fetch(origin + "/v1" + path, {
      ...options,
      credentials: "include",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(options.signal ? [options.signal] : [])]),
      headers,
    });
    if (!response.ok) throw new RequestError(response.status, response.headers.get("Retry-After"));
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
    return "/organizations/" + encodeURIComponent(organizationId) + "/workspaces";
  }

  return {
    session: (signal: AbortSignal | null = null) => request("/auth/session", { signal }),
    login: (email: string, password: string) => request("/auth/login", {
      method: "POST", body: JSON.stringify({ email, password }),
    }),
    logout: () => request("/auth/logout", { method: "POST" }),
    organizations: (signal?: AbortSignal) => list<Organization>("/organizations", signal),
    workspaces: (organizationId: string, signal?: AbortSignal) => list<Workspace>(workspacePath(organizationId), signal),
    context: (signal: AbortSignal | null = null) => read<{ workspace: Workspace | null }>("/workspace-context", { signal }),
    select: (organizationId: string, workspaceId: string) => read<Workspace>(
      workspacePath(organizationId) + "/" + encodeURIComponent(workspaceId) + "/switch", { method: "POST" },
    ),
  };
}
