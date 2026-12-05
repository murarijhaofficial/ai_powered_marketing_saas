"use client";

import { AppShell } from "@marketing/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createWorkspaceApi, RequestError } from "./workspace-api";
import type { Organization, Workspace } from "./workspace-api";

type Catalog = {
  organizations: Organization[];
  organizationId: string;
  workspaces: Workspace[];
  workspace: Workspace | null;
};
type View =
  | { kind: "loading" | "signed-out" | "unavailable" }
  | { kind: "signed-in"; catalog: Catalog };

function feedback(error: unknown, action: "signin" | "switch" | "signout") {
  if (error instanceof RequestError) {
    if (error.status === 401 && action === "signin") return "Invalid email or password.";
    if (error.status === 400 && action === "signin") return "Enter a valid email address and password.";
    if (error.status === 429) {
      const seconds = Number(error.retryAfter);
      const minutes = Math.ceil(seconds / 60);
      return Number.isFinite(minutes) && minutes > 1
        ? `Too many attempts. Try again in ${minutes} minutes.`
        : "Too many attempts. Wait a moment and try again.";
    }
    if (error.status === 403) return "You don’t have permission to complete this action.";
    if (error.status === 404 && action === "switch") return "This workspace or organization is no longer available. Refresh your access.";
  }
  if (action === "switch") return "The selection could not be confirmed. Try again or refresh your access.";
  if (action === "signout") return "Sign-out could not be confirmed. Try again.";
  return "Sign-in is temporarily unavailable. Try again.";
}

function SignIn({ busy, error, onSubmit }: {
  busy: boolean;
  error: string;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <section className="signin" aria-labelledby="signin-heading">
      <form className="signin-form" onSubmit={onSubmit}>
        <div>
          <h1 id="signin-heading">Sign in</h1>
          <p>Use your account to open your marketing workspace.</p>
        </div>
        {error && <p className="notice" role="alert">{error}</p>}
        <label>Email address<input name="email" type="email" autoComplete="username" maxLength={254} required /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
        <button className="button primary" type="submit" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
      <div className="signin-panel">
        <div className="panel-grid" aria-hidden="true" />
        <span>Marketing workspace</span>
        <p>Find and switch between the workspaces you have access to.</p>
      </div>
    </section>
  );
}

export function WorkspaceShell({ name, apiOrigin }: { name: string; apiOrigin: string | undefined }) {
  const api = useMemo(() => apiOrigin ? createWorkspaceApi(apiOrigin) : undefined, [apiOrigin]);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const focusMain = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function restore() {
      try {
        if (!api) return setView({ kind: "unavailable" });
        await api.session(signal);
        const [organizations, { workspace }] = await Promise.all([api.organizations(signal), api.context(signal)]);
        const organizationId = workspace?.organizationId ?? organizations[0]?.id ?? "";
        const workspaces = organizationId ? await api.workspaces(organizationId, signal) : [];
        if (signal.aborted) return;
        const current = workspaces.find(({ id }) => id === workspace?.id) ?? null;
        setDraft(current?.id ?? "");
        setView({ kind: "signed-in", catalog: { organizations, organizationId, workspaces, workspace: current } });
      } catch (cause) {
        if (signal.aborted) return;
        setView({ kind: cause instanceof RequestError && cause.status === 401 ? "signed-out" : "unavailable" });
      }
    }
    void restore();
    return () => controller.abort();
  }, [api, refresh]);

  useEffect(() => {
    if (focusMain.current && view.kind !== "loading") {
      focusMain.current = false;
      document.getElementById("main-content")?.focus();
    }
  }, [view.kind]);

  function reload() {
    focusMain.current = true;
    setError("");
    setStatus("");
    setView({ kind: "loading" });
    setRefresh((value) => value + 1);
  }

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!api || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const password = form.elements.namedItem("password") as HTMLInputElement;
    password.value = "";
    setBusy("Signing in…");
    setError("");
    try {
      await api.login(String(fields.get("email")), String(fields.get("password")));
      reload();
    } catch (cause) {
      setError(feedback(cause, "signin"));
    } finally {
      setBusy("");
    }
  }

  async function signOut() {
    if (!api || busy) return;
    setBusy("Signing out…");
    setError("");
    setStatus("");
    try {
      await api.logout();
      focusMain.current = true;
      setDraft("");
      setView({ kind: "signed-out" });
    } catch (cause) {
      setError(feedback(cause, "signout"));
    } finally {
      setBusy("");
    }
  }

  async function changeSelection(organizationId: string, workspaceId?: string) {
    if (!api || busy || view.kind !== "signed-in") return;
    const { catalog } = view;
    setBusy(workspaceId ? "Switching workspace…" : "Loading workspaces…");
    setError("");
    setStatus("");
    try {
      if (workspaceId) {
        const workspace = await api.select(organizationId, workspaceId);
        setView({ kind: "signed-in", catalog: { ...catalog, workspace } });
        setStatus(`Switched to ${workspace.name}.`);
      } else {
        const workspaces = await api.workspaces(organizationId);
        const selectedId = catalog.workspace?.id;
        setDraft(selectedId && workspaces.some(({ id }) => id === selectedId) ? selectedId : "");
        setView({ kind: "signed-in", catalog: { ...catalog, organizationId, workspaces } });
      }
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 401) {
        focusMain.current = true;
        setDraft("");
        setView({ kind: "signed-out" });
        setError("Your session has ended. Sign in to continue.");
      } else {
        setError(feedback(cause, "switch"));
      }
    } finally {
      setBusy("");
    }
  }

  if (view.kind !== "signed-in") {
    return (
      <AppShell name={name} header={<a className="quiet-link" href="/health/live">Service status</a>}>
        {view.kind === "signed-out" && <SignIn busy={Boolean(busy)} error={error} onSubmit={signIn} />}
        {view.kind === "loading" && <p className="state-panel" role="status">Checking your session…</p>}
        {view.kind === "unavailable" && (
          <section className="state-panel" aria-labelledby="unavailable-title">
            <h1 id="unavailable-title">Workspace unavailable</h1>
            <p role="alert">{api ? "Your session could not be loaded. Try again." : "The workspace API is not configured."}</p>
            {api && <button className="button primary" type="button" onClick={reload}>Try again</button>}
          </section>
        )}
      </AppShell>
    );
  }

  const { organizations, organizationId, workspaces, workspace } = view.catalog;
  const activeOrganization = organizations.find(({ id }) => id === workspace?.organizationId);
  const navigation = (
    <>
      <nav aria-label="Workspace navigation">
        <a href="#overview" className="nav-current" aria-current="page"><span className="overview-icon" aria-hidden="true" />Overview</a>
      </nav>
      {organizations.length > 0 && (
        <form className="switcher" aria-label="Workspace switcher" onSubmit={(event) => {
          event.preventDefault();
          if (draft && draft !== workspace?.id) void changeSelection(organizationId, draft);
        }}>
          <label>Organization
            <select value={organizationId} aria-disabled={Boolean(busy)} onChange={(event) => void changeSelection(event.target.value)}>
              {organizations.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label>Workspace
            <select value={draft} disabled={!workspaces.length} aria-disabled={Boolean(busy) || !workspaces.length}
              onChange={(event) => { if (!busy) setDraft(event.target.value); }}>
              <option value="">{workspaces.length ? "Choose a workspace" : "No accessible workspaces"}</option>
              {workspaces.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <button className="button secondary" type="submit" disabled={Boolean(busy) || !draft || draft === workspace?.id}>Switch workspace</button>
        </form>
      )}
    </>
  );

  return (
    <AppShell name={name} navigation={navigation} header={
      <button className="button secondary" type="button" disabled={Boolean(busy)} onClick={() => void signOut()}>Sign out</button>
    }>
      <div className="overview" id="overview" tabIndex={-1}>
        <div className="context-line">{activeOrganization?.name ?? "Workspace"}</div>
        <h1>Overview</h1>
        {error && <div className="notice"><p role="alert">{error}</p><button className="button secondary" type="button" onClick={reload}>Refresh access</button></div>}
        <p className="live-status" role="status">{busy || status}</p>
        <section className="state-panel" aria-labelledby="workspace-title">
          <span className="workspace-icon" aria-hidden="true"><span /></span>
          <h2 id="workspace-title">{workspace?.name ?? (organizations.length ? "No workspace selected" : "No organizations yet")}</h2>
          <p>{workspace
            ? "This workspace is active for your session."
            : organizations.length
              ? workspaces.length ? "Choose a workspace to get started." : "Choose another organization if you have access to one."
              : "Your account has no organization memberships yet."}</p>
        </section>
      </div>
    </AppShell>
  );
}
