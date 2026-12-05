"use client";

import { AppShell } from "@marketing/ui";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { AccountForm, accountError } from "./account/account-form";
import { FormFeedback, useFormSubmission, useRetryWait } from "./form-controls";
import { finishSelectedWorkspace, pendingOperation, provision, ProvisioningBusy } from "./provisioning";
import type { Scope } from "./provisioning";
import { Settings } from "./settings/settings";
import type { SettingsSection } from "./settings/sections";
import { createWorkspaceApi, RequestError } from "./workspace-api";
import type { Organization, Workspace } from "./workspace-api";
import { Setup } from "./workspace-setup";

type Catalog = {
  actorId: string;
  organizations: Organization[];
  organizationId: string;
  workspaces: Workspace[];
  workspace: Workspace | null;
};
type View =
  | { kind: "loading" | "signed-out" | "unavailable" }
  | { kind: "signed-in"; catalog: Catalog };

export function WorkspaceShell({ name, apiOrigin, settings }: { name: string; apiOrigin: string | undefined; settings?: SettingsSection }) {
  const api = useMemo(() => apiOrigin ? createWorkspaceApi(apiOrigin) : undefined, [apiOrigin]);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [refresh, setRefresh] = useState(0);
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const focusMain = useRef(false);
  const refreshOrganization = useRef("");
  const submission = useFormSubmission();
  const { busy, submit } = submission;
  const { waiting, defer } = useRetryWait();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function restore() {
      try {
        if (!api) return setView({ kind: "unavailable" });
        const { actorId } = await api.session(signal);
        const [organizations, { workspace }] = await Promise.all([api.organizations(signal), api.context(signal)]);
        const recover = organizations.find(({ id }) => pendingOperation(actorId, "workspace", id));
        const preferred = organizations.find(({ id }) => id === refreshOrganization.current);
        const organizationId = preferred?.id ?? workspace?.organizationId ?? recover?.id ?? organizations[0]?.id ?? "";
        const workspaces = organizationId ? await api.workspaces(organizationId, signal) : [];
        if (signal.aborted) return;
        if (workspace) finishSelectedWorkspace(actorId, workspace.organizationId, workspace.id);
        setDraft(workspaces.find(({ id }) => id === workspace?.id)?.id ?? "");
        setView({ kind: "signed-in", catalog: { actorId, organizations, organizationId, workspaces, workspace } });
      } catch (cause) {
        if (signal.aborted) return;
        const signedOut = cause instanceof RequestError && cause.status === 401;
        if (signedOut && refresh) setError("Your session has ended. Sign in to continue.");
        setView({ kind: signedOut ? "signed-out" : "unavailable" });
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

  function reload(message = "", organizationId = "") {
    refreshOrganization.current = organizationId;
    focusMain.current = true;
    setError("");
    setStatus(message);
    setView({ kind: "loading" });
    setRefresh((value) => value + 1);
  }

  function signedOut(message = "") {
    focusMain.current = true;
    setDraft("");
    setStatus("");
    setError(message);
    setView({ kind: "signed-out" });
  }

  function failed(cause: unknown, fallback: string) {
    if (cause instanceof RequestError) {
      if (cause.status === 401) return signedOut("Your session has ended. Sign in to continue.");
      if (cause.status === 404 || cause.status === 403) return reload("This action is unavailable. Your access has been refreshed.");
      if (cause.status === 409) return setError("This setup conflicts with an earlier request. Refresh access to check what was created.");
    }
    defer(cause);
    setError(cause instanceof ProvisioningBusy ? "Setup is in progress in another tab. Wait for it to finish, then refresh access."
      : accountError(cause, fallback));
  }

  function update(catalog: Catalog, message = "") {
    setDraft(catalog.workspaces.find(({ id }) => id === catalog.workspace?.id)?.id ?? "");
    setView({ kind: "signed-in", catalog });
    setStatus(message);
  }

  if (view.kind !== "signed-in") {
    return (
      <AppShell name={name} header={<a className="quiet-link" href="/health/live">Service status</a>}>
        {view.kind === "signed-out" && api && (
          <section className="account-card" aria-labelledby="signin-heading">
            <header><h1 id="signin-heading">Sign in</h1><p>Open your marketing workspace.</p></header>
            <FormFeedback error={error} />
            <AccountForm mode="signin" action={async (email, password) => {
              setError("");
              await api.login(email, password);
              reload();
            }} />
            <div className="account-links">
              <Link prefetch={false} className="quiet-link" href="/account/forgot-password">Forgot password?</Link>
              <Link prefetch={false} className="quiet-link" href="/account/register">Create an account</Link>
            </div>
          </section>
        )}
        {view.kind === "loading" && <p className="state-panel" role="status">Checking your session…</p>}
        {view.kind === "unavailable" && (
          <section className="state-panel" aria-labelledby="unavailable-title">
            <h1 id="unavailable-title">Workspace unavailable</h1>
            <p role="alert">{api ? "Your session could not be loaded. Try again." : "The workspace API is not configured."}</p>
            {api && <button className="button primary" type="button" onClick={() => reload()}>Try again</button>}
          </section>
        )}
      </AppShell>
    );
  }

  const { catalog } = view;
  const { actorId, organizations, organizationId, workspaces, workspace } = catalog;
  const organization = organizations.find(({ id }) => id === organizationId);
  const activeOrganization = organizations.find(({ id }) => id === workspace?.organizationId);
  const pendingOrganization = pendingOperation(actorId, "organization");
  const pendingWorkspace = pendingOperation(actorId, "workspace", organizationId);
  const setupOrganization = pendingOrganization ? undefined : organization;
  const canCreateWorkspace = organization?.role === "owner" || organization?.role === "admin";

  function changeSelection(nextOrganizationId: string, workspaceId?: string) {
    if (!api) return;
    void submit(async () => {
      setError("");
      setStatus("");
      try {
        if (workspaceId) {
          const chosen = await api.select(nextOrganizationId, workspaceId);
          update({ ...catalog, workspace: chosen }, `Switched to ${chosen.name}.`);
        } else {
          const available = await api.workspaces(nextOrganizationId);
          update({ ...catalog, organizationId: nextOrganizationId, workspaces: available });
        }
      } catch (cause) {
        failed(cause, "The selection could not be confirmed. Try again or refresh your access.");
      }
    });
  }

  function create(scope: Scope, resourceName: string) {
    if (!api || waiting || (scope === "workspace" && !canCreateWorkspace)) return;
    void submit(async () => {
      setError("");
      setStatus("");
      try {
        if (scope === "organization") {
          const loadOrganization = async (created: Organization) => ({
            created,
            available: await api.workspaces(created.id),
          });
          const { created, available } = await provision(actorId, scope, "", resourceName,
            async () => {
              const existing = (await api.organizations())[0];
              return existing ? loadOrganization(existing) : undefined;
            },
            async ({ key, name: savedName }) => loadOrganization(await api.createOrganization(savedName, key)));
          update({
            ...catalog, organizations: [...organizations.filter(({ id }) => id !== created.id), created],
            organizationId: created.id, workspaces: available,
          }, `Continue setup for ${created.name}.`);
        } else {
          const result = await provision<{ available: Workspace[]; selected: Workspace | null }>(actorId, scope, organizationId, resourceName,
            async () => {
              const available = await api.workspaces(organizationId);
              return available.length ? { available, selected: null } : undefined;
            },
            async ({ key, name: savedName }, rememberWorkspace) => {
              const created = await api.createWorkspace(organizationId, savedName, key);
              rememberWorkspace(created.id);
              const selected = await api.select(organizationId, created.id);
              return { available: [...workspaces.filter(({ id }) => id !== selected.id), selected], selected };
            });
          update({ ...catalog, workspaces: result.available, workspace: result.selected },
            result.selected ? `Opened ${result.selected.name}.` : "Choose from the workspaces available to your account.");
        }
      } catch (cause) {
        failed(cause, "Setup could not be confirmed. Retry to continue the same setup.");
      }
    });
  }

  function signOut() {
    if (!api) return;
    void submit(async () => {
      setError("");
      try {
        await api.logout();
        signedOut();
      } catch (cause) {
        failed(cause, "Sign-out could not be confirmed. Try again.");
      }
    });
  }

  const navigation = (
    <>
      <nav aria-label="Workspace navigation">
        <Link prefetch={false} href={settings ? "/" : "#overview"} className="shell-nav-link"
          aria-current={settings ? undefined : "page"}><span className="overview-icon" aria-hidden="true" />Overview</Link>
        <Link prefetch={false} href="/settings/organization" className="shell-nav-link" aria-current={settings ? "true" : undefined}>Settings</Link>
      </nav>
      {organizations.length > 0 && (
        <form className="switcher" aria-label="Workspace switcher" onSubmit={(event) => {
          event.preventDefault();
          if (draft && draft !== workspace?.id) changeSelection(organizationId, draft);
        }}>
          <label>Organization
            <select value={organizationId} disabled={busy} onChange={(event) => changeSelection(event.target.value)}>
              {organizations.map(({ id, name: label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <label>Workspace
            <select value={draft} disabled={busy || !workspaces.length} onChange={(event) => setDraft(event.target.value)}>
              <option value="">{workspaces.length ? "Choose a workspace" : "No accessible workspaces"}</option>
              {workspaces.map(({ id, name: label }) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <button className="button secondary" type="submit" disabled={busy || !draft || draft === workspace?.id}>Switch workspace</button>
        </form>
      )}
    </>
  );

  return (
    <AppShell name={name} navigation={navigation} header={
      <div className="account-actions">
        <Link prefetch={false} className="quiet-link" href="/account/verify-email">Email verification</Link>
        <button className="button secondary" type="button" disabled={busy} onClick={signOut}>Sign out</button>
      </div>
    }>
      {settings && api ? <>
        <FormFeedback status={status} error={error} />
        <Settings key={settings} section={settings} api={api} submission={submission} onSignedOut={() => signedOut()}
          catalog={{
            actorId, organization, workspaces, activeWorkspace: workspace,
            accessChanged(message) { reload(message, organizationId); },
            onOrganization(updated, available) {
              const next = organizations.some(({ id }) => id === updated.id) ?
                organizations.map((entry) => entry.id === updated.id ? updated : entry) : [...organizations, updated];
              update({ ...catalog, organizationId: updated.id, organizations: next, workspaces: available ?? workspaces });
            },
            onWorkspace(updated) {
              const next = workspaces.some(({ id }) => id === updated.id) ?
                workspaces.map((entry) => entry.id === updated.id ? updated : entry) : [...workspaces, updated];
              update({ ...catalog, workspaces: next, workspace: workspace?.id === updated.id ? updated : workspace });
            },
            onSwitch(selected) { update({ ...catalog, workspace: selected }); },
          }} />
      </> : <div className="overview" id="overview" tabIndex={-1}>
        <div className="context-line">{activeOrganization?.name ?? organization?.name ?? "Workspace"}</div>
        <h1>{workspace ? "Overview" : "Workspace setup"}</h1>
        {error && <div className="notice"><p role="alert">{error}</p><button className="button secondary" type="button" onClick={() => reload()}>Refresh access</button></div>}
        <p className="live-status" role="status">{busy ? "Working…" : status}</p>
        {workspace ? <section className="state-panel" aria-labelledby="workspace-title">
          <span className="workspace-icon" aria-hidden="true"><span /></span>
          <h2 id="workspace-title">{workspace.name}</h2>
          <p>This workspace is active for your session.</p>
        </section> : <Setup key={setupOrganization?.id ?? "organization"} organizationName={setupOrganization?.name}
          canCreate={!setupOrganization || canCreateWorkspace} hasWorkspaces={Boolean(setupOrganization && workspaces.length)}
          pendingName={pendingOrganization?.name ?? pendingWorkspace?.name} busy={busy} waiting={waiting} onCreate={create} />}
      </div>}
    </AppShell>
  );
}
