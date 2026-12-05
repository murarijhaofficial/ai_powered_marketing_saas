type Pending = { key: string; name: string; workspaceId?: string };
export type Scope = "organization" | "workspace";

function storageKey(actorId: string, scope: Scope, organizationId: string, intent: "onboarding" | "settings") {
  return "marketing:" + intent + ":" + actorId + ":" + scope + ":" + organizationId;
}

export function pendingOperation(actorId: string, scope: Scope, organizationId = "", intent: "onboarding" | "settings" = "onboarding"): Pending | null {
  try {
    const raw = localStorage.getItem(storageKey(actorId, scope, organizationId, intent));
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<Pending> | null;
    if (!value || typeof value.key !== "string" || typeof value.name !== "string") return null;
    return {
      key: value.key,
      name: value.name,
      ...(typeof value.workspaceId === "string" && { workspaceId: value.workspaceId }),
    };
  } catch {
    return null;
  }
}

export function finishSelectedWorkspace(actorId: string, organizationId: string, workspaceId: string) {
  if (pendingOperation(actorId, "workspace", organizationId)?.workspaceId === workspaceId) {
    localStorage.removeItem(storageKey(actorId, "workspace", organizationId, "onboarding"));
  }
}

export async function provision<T>(actorId: string, scope: Scope, organizationId: string, name: string,
  existing: () => Promise<T | undefined>,
  create: (operation: Pending, rememberWorkspace: (workspaceId: string) => void) => Promise<T>,
  intent: "onboarding" | "settings" = "onboarding"): Promise<T> {
  const storage = storageKey(actorId, scope, organizationId, intent);
  async function run(lock?: Lock | null) {
    if (lock === null) throw new ProvisioningBusy();
    let operation = pendingOperation(actorId, scope, organizationId, intent);
    if (!operation) {
      const resource = await existing();
      if (resource) return resource;
      operation = { key: crypto.randomUUID(), name };
      // Persist before starting the request so a reload can recover an ambiguous result.
      localStorage.setItem(storage, JSON.stringify(operation));
    }
    const result = await create(operation, (workspaceId) => {
      localStorage.setItem(storage, JSON.stringify({ ...operation, workspaceId }));
    });
    localStorage.removeItem(storage);
    return result;
  }
  return navigator.locks ? navigator.locks.request(storage, { ifAvailable: true }, run) : run();
}

export class ProvisioningBusy extends Error {}
