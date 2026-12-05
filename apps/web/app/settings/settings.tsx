"use client";

import Link from "next/link";
import { useState } from "react";
import { FormFeedback, useFormSubmission } from "../form-controls";
import { pendingOperation, provision } from "../provisioning";
import type { Organization, Workspace, WorkspaceApi } from "../workspace-api";
import { ConfirmAction, DataTable, Indicator, NameForm, useSettingsActions } from "./controls";
import type { SettingsActions } from "./controls";
import { TeamSettings } from "./team";
import { settingsSections } from "./sections";
import type { SettingsSection } from "./sections";

type WorkspaceCatalog = {
  actorId: string;
  organization: Organization | undefined;
  workspaces: Workspace[];
  activeWorkspace: Workspace | null;
  accessChanged: (message: string) => void;
  onOrganization: (organization: Organization, workspaces?: Workspace[]) => void;
  onWorkspace: (workspace: Workspace) => void;
  onSwitch: (workspace: Workspace) => void;
};

function canManage(organization: Organization) {
  return organization.role === "owner" || organization.role === "admin";
}

function OrganizationSettings({ api, catalog, actions }: {
  api: WorkspaceApi; catalog: WorkspaceCatalog; actions: SettingsActions;
}) {
  const { actorId, organization, onOrganization, accessChanged } = catalog;
  const pending = pendingOperation(actorId, "organization", "", "settings");
  return <>
    <section className="settings-card" aria-labelledby="organization-profile">
      <h2 id="organization-profile">Organization profile</h2>
      {!organization ? <p>Select or create an organization to manage its settings.</p> : <>
        <p>Your role <Indicator value={organization.role} /></p>
        {canManage(organization) ? <NameForm key={organization.name} label="Organization name" initial={organization.name}
          button="Save organization name" disabled={actions.disabled} onSave={(name) => actions.act(async () => {
            onOrganization(await api.renameOrganization(organization.id, name));
          }, "Organization name saved.", "The organization name could not be saved.")} /> : <p>{organization.name}</p>}
      </>}
    </section>
    <section className="settings-card" aria-labelledby="new-organization-title">
      <h2 id="new-organization-title">Create organization</h2>
      <NameForm label="New organization name" initial={pending?.name} pending={Boolean(pending)}
        button="Create organization" disabled={actions.disabled} onSave={(name, form) => actions.act(async () => {
          const created = await provision(actorId, "organization", "", name, async () => undefined, async (operation) =>
            api.createOrganization(operation.name, operation.key), "settings");
          onOrganization(created, []);
          form.reset();
        }, "Organization created.", "Creation could not be confirmed. Retry to continue the same request.")} />
    </section>
    {organization && canManage(organization) && <TeamSettings key={organization.id}
      api={api} actorId={actorId} organization={organization} actions={actions} accessChanged={accessChanged} />}
  </>;
}

function WorkspaceSettings({ api, catalog, actions }: {
  api: WorkspaceApi; catalog: WorkspaceCatalog & { organization: Organization }; actions: SettingsActions;
}) {
  const { actorId, organization, workspaces, activeWorkspace, accessChanged, onWorkspace, onSwitch } = catalog;
  const [selectedId, setSelectedId] = useState(activeWorkspace?.organizationId === organization.id ? activeWorkspace.id : workspaces[0]?.id);
  const pending = pendingOperation(actorId, "workspace", organization.id, "settings");
  const current = workspaces.find(({ id }) => id === selectedId);
  const manager = canManage(organization);
  return <>
    <section className="settings-card" aria-labelledby="workspace-list-heading">
      <h2 id="workspace-list-heading">Available workspaces</h2>
      {workspaces.length ? <DataTable title="Available workspaces" columns={["Workspace", "Status", "Actions"]}>
        {workspaces.map((workspace) => <tr key={workspace.id}>
          <th scope="row">{workspace.name}</th>
          <td>{activeWorkspace?.id === workspace.id ? <Indicator value="active" /> : "—"}</td>
          <td><div className="settings-actions">
            <button className="button secondary" type="button" aria-pressed={selectedId === workspace.id}
              aria-label={`View settings for ${workspace.name}`} disabled={actions.busy} onClick={() => setSelectedId(workspace.id)}>
              Settings
            </button>
            {workspace.id !== activeWorkspace?.id && <button className="button secondary" type="button"
              aria-label={`Switch to ${workspace.name}`} disabled={actions.disabled} onClick={() => actions.act(async () => {
                onSwitch(await api.select(organization.id, workspace.id));
              }, `Switched to ${workspace.name}.`, "The workspace switch could not be confirmed. Refresh access and try again.")}>Switch</button>}
          </div></td>
        </tr>)}
      </DataTable> : <p>No workspaces are available in this organization.</p>}
    </section>
    {manager && <section className="settings-card" aria-labelledby="new-workspace-title">
      <h2 id="new-workspace-title">Create workspace</h2>
      <NameForm label="New workspace name" initial={pending?.name} pending={Boolean(pending)}
        button="Create workspace" disabled={actions.disabled} onSave={(name, form) => actions.act(async () => {
          const created = await provision(actorId, "workspace", organization.id, name, async () => undefined, async (operation) =>
            api.createWorkspace(organization.id, operation.name, operation.key), "settings");
          onWorkspace(created);
          setSelectedId(created.id);
          form.reset();
        }, "Workspace created.", "Creation could not be confirmed. Retry to continue the same request.")} />
    </section>}
    {current && <section className="settings-card" aria-labelledby="workspace-profile">
      <h2 id="workspace-profile">{current.name}</h2>
      {manager && <NameForm key={current.id + current.name} label="Workspace name" initial={current.name}
        button="Save workspace name" disabled={actions.disabled} onSave={(name) => actions.act(async () => {
          onWorkspace(await api.renameWorkspace(organization.id, current.id, name));
        }, "Workspace name saved.", "The workspace name could not be saved.")} />}
    </section>}
    {current && manager && <TeamSettings key={current.id} api={api} actorId={actorId} organization={organization}
      workspace={current} actions={actions} accessChanged={accessChanged} />}
  </>;
}

export function Settings({ section, api, catalog, onSignedOut, submission }: {
  section: SettingsSection; api: WorkspaceApi; catalog: WorkspaceCatalog; onSignedOut: () => void;
  submission: ReturnType<typeof useFormSubmission>;
}) {
  const actions = useSettingsActions(catalog.accessChanged, submission);
  const { organization } = catalog;
  return <div className="settings-page" aria-busy={actions.busy}>
    <header className="settings-heading">
      <nav className="settings-nav" aria-label="Settings navigation">
        {Object.entries(settingsSections).map(([id, label]) => <Link key={id} prefetch={false} href={`/settings/${id}`}
          aria-current={section === id ? "page" : undefined}>{label}</Link>)}
      </nav>
      <h1>{settingsSections[section]} settings</h1>
      {section !== "account" && organization && <p>{organization.name}</p>}
    </header>
    <FormFeedback status={actions.status} error={actions.error} />
    <div>
      {section === "organization" && <OrganizationSettings api={api} catalog={catalog} actions={actions} />}
      {section === "workspaces" && (organization ?
        <WorkspaceSettings key={organization.id} api={api} catalog={{ ...catalog, organization }} actions={actions} /> :
        <div className="settings-card"><p>Create or join an organization to access its workspaces.</p>
          <Link href="/settings/organization" prefetch={false}>Organization settings</Link></div>)}
      {section === "account" && <>
        <section className="settings-card" aria-labelledby="account-identity">
          <h2 id="account-identity">Account identity</h2>
          <p><Link href="/account/verify-email" prefetch={false}>Verify your email</Link></p>
          <p><Link href="/account/forgot-password" prefetch={false}>Request a password reset</Link></p>
        </section>
        <section className="settings-card" aria-labelledby="account-sessions">
          <h2 id="account-sessions">Sessions</h2>
          <p>End every session for this account, including this one.</p>
          <ConfirmAction label="Sign out from all devices" title="Sign out from all devices?"
            description="You will need to sign in again on each device." disabled={actions.disabled} onConfirm={() => actions.act(async () => {
              await api.logoutAll();
              onSignedOut();
            }, "", "Sign-out could not be confirmed. Try again.")} />
        </section>
      </>}
    </div>
  </div>;
}
