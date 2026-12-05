"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Field, focusField, FormFeedback } from "../form-controls";
import { emailError } from "../form-validation";
import { RequestError } from "../workspace-api";
import type { Invitation, InvitationRole, Membership, Organization, Workspace, WorkspaceApi } from "../workspace-api";
import { ConfirmAction, DataTable, Indicator, SettingsLoading } from "./controls";
import type { SettingsActions } from "./controls";

const organizationRoles = ["member", "admin", "owner"] as const;
const workspaceRoles = ["viewer", "editor"] as const;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

type Team = ReturnType<WorkspaceApi["team"]>;
type TeamData = { members: Membership[]; invitations: Invitation[] };
type Load = { kind: "loading" | "error" } | { kind: "ready"; data: TeamData };

function RoleForm({ member, options, disabled, change }: {
  member: Membership; options: readonly Membership["role"][]; disabled: boolean;
  change: (role: Membership["role"]) => void;
}) {
  const [role, setRole] = useState(member.role);
  return <form className="settings-actions" onSubmit={(event) => {
    event.preventDefault();
    if (!disabled && role !== member.role) change(role);
  }}>
    <select aria-label={"Role for " + member.id} value={role} disabled={disabled}
      onChange={(event) => setRole(options.find((option) => option === event.target.value) ?? member.role)}>
      {options.map((option) => <option key={option} value={option}>{option}</option>)}
    </select>
    <button className="button secondary" type="submit" disabled={disabled || role === member.role}>Save role</button>
  </form>;
}

function Members({ data, organization, workspace, actorId, disabled, update }: {
  data: Membership[]; organization: Organization; workspace: Workspace | undefined; actorId: string; disabled: boolean;
  update: (member: Membership, role: Membership["role"] | null) => void;
}) {
  const [search, setSearch] = useState("");
  const visible = data.filter(({ id, role }) => (id + " " + role).includes(search.trim().toLowerCase()));
  const owners = data.filter(({ role }) => role === "owner").length;
  return <section className="settings-card" aria-labelledby="members-heading">
    <h2 id="members-heading">{workspace ? "Workspace access" : "Organization members"}</h2>
    {workspace && <p>Owners and admins inherit access. Invite people to grant new workspace access.</p>}
    <label className="settings-filter">Search members by ID or role
      <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
    </label>
    {visible.length === 0 ? <p>{data.length ? "No matching members." : "No members to display."}</p> :
      <DataTable title={workspace ? "Workspace members" : "Organization members"} columns={["Member ID", "Role", "Actions"]}>
        {visible.map((member) => {
          const inherited = workspace && (member.role === "owner" || member.role === "admin");
          const lastOwner = !workspace && member.role === "owner" && owners === 1;
          const canEdit = workspace ? !inherited : organization.role === "owner" && !lastOwner;
          return <tr key={member.id}>
            <th scope="row"><span className="member-id">{member.id}</span>{member.id === actorId && <span className="member-note">You</span>}</th>
            <td><Indicator value={member.role} />{inherited && <span className="member-note">Inherited</span>}</td>
            <td>{canEdit ? <div className="settings-actions">
              <RoleForm key={member.role} member={member} options={workspace ? workspaceRoles : organizationRoles}
                disabled={disabled} change={(role) => update(member, role)} />
              <ConfirmAction label={workspace ? "Remove access" : "Remove member"}
                title={workspace ? "Remove workspace access?" : "Remove organization member?"}
                description={workspace ? "This removes the member’s grant for this workspace." :
                  "This removes organization membership and the member’s workspace grants."}
                disabled={disabled} onConfirm={() => update(member, null)} />
            </div> : lastOwner ? "Last owner" : "—"}</td>
          </tr>;
        })}
      </DataTable>}
  </section>;
}

function InviteForm({ options, disabled, send }: {
  options: readonly InvitationRole[]; disabled: boolean;
  send: (email: string, role: InvitationRole, form: HTMLFormElement) => void;
}) {
  const [error, setError] = useState("");
  function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get("email") ?? "").trim();
    const message = emailError(email);
    setError(message);
    if (message) return focusField(event, "email");
    const role = options.find((item) => item === data.get("role"));
    if (role) send(email, role, form);
  }
  return <form className="settings-form" onSubmit={invite} noValidate>
    <Field label="Invite by email" name="email" type="email" error={error} />
    <label>Invitation role<select name="role">{options.map((role) => <option key={role} value={role}>{role}</option>)}</select></label>
    <button className="button primary" type="submit" disabled={disabled}>Send invitation</button>
  </form>;
}

function Invitations({ data, organization, workspace, disabled, send, change }: {
  data: Invitation[]; organization: Organization; workspace: Workspace | undefined; disabled: boolean;
  send: (email: string, role: InvitationRole, form: HTMLFormElement) => void;
  change: (invitation: Invitation, action: "resend" | "revoke") => void;
}) {
  const [filter, setFilter] = useState("all");
  const visible = data.filter(({ status }) => filter === "all" || filter === status);
  const options = workspace ? workspaceRoles : organization.role === "owner" ? ["member", "admin"] as const : ["member"] as const;

  return <section className="settings-card" aria-labelledby="invites-heading">
    <h2 id="invites-heading">{workspace ? "Workspace invitations" : "Organization invitations"}</h2>
    <InviteForm options={options} disabled={disabled} send={send} />
    <label className="settings-filter">Invitation status
      <select value={filter} onChange={(event) => setFilter(event.target.value)}>
        {["all", "pending", "expired", "accepted", "revoked"].map((option) => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>
    {visible.length === 0 ? <p>{data.length ? "No invitations match this status." : "No invitations yet."}</p> :
      <DataTable title="Invitations" columns={["Email", "Role", "Status", "Expires", "Actions"]}>
        {visible.map((invitation) => {
          const { id, email, role, status, expiresAt, sendCount } = invitation;
          const canManage = (status === "pending" || status === "expired") && (role !== "admin" || organization.role === "owner");
          return <tr key={id}>
            <th scope="row">{email}</th><td><Indicator value={role} /></td><td><Indicator value={status} /></td>
            <td><time dateTime={expiresAt}>{dateFormat.format(new Date(expiresAt))}</time></td>
            <td>{canManage ? <div className="settings-actions">
              {sendCount < 3 && <button className="button secondary" type="button" disabled={disabled}
                onClick={() => change(invitation, "resend")}>Resend</button>}
              <ConfirmAction label="Revoke" title="Revoke invitation?" description={`The invitation link sent to ${email} will stop working.`}
                disabled={disabled} onConfirm={() => change(invitation, "revoke")} />
            </div> : "—"}</td>
          </tr>;
        })}
      </DataTable>}
  </section>;
}

export function TeamSettings({ api, actorId, organization, workspace, actions, accessChanged }: {
  api: WorkspaceApi; actorId: string; organization: Organization; workspace?: Workspace | undefined; actions: SettingsActions;
  accessChanged: (message: string) => void;
}) {
  const workspaceId = workspace?.id;
  const organizationId = organization.id;
  const team: Team = useMemo(() => api.team(organizationId, workspaceId), [api, organizationId, workspaceId]);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [version, setVersion] = useState(0);
  const latestAccessChanged = useRef(accessChanged);
  useEffect(() => { latestAccessChanged.current = accessChanged; }, [accessChanged]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([team.memberships(signal), team.invitations(signal)]).then(([members, invitations]) => {
      if (!signal.aborted) setLoad({ kind: "ready", data: { members, invitations } });
    }).catch((cause: unknown) => {
      if (signal.aborted) return;
      if (cause instanceof RequestError && cause.status === 401) {
        latestAccessChanged.current("Your session has ended. Sign in to continue.");
      } else {
        setLoad({ kind: "error" });
      }
    });
    return () => controller.abort();
  }, [team, version]);

  function reload() {
    setVersion((current) => current + 1);
  }

  if (load.kind === "loading") return <SettingsLoading label="Loading team settings…" />;
  if (load.kind !== "ready") return <div className="settings-card">
    <FormFeedback error="Team settings could not be loaded." />
    <button className="button secondary" type="button" onClick={() => { setLoad({ kind: "loading" }); reload(); }}>Try again</button>
    <button className="button secondary" type="button" onClick={() => accessChanged("")}>Refresh access</button>
  </div>;

  function update(member: Membership, role: Membership["role"] | null) {
    actions.act(async () => {
      await team.changeRole(member.id, role);
      if (!workspace && member.id === actorId) accessChanged(role ? "Your organization role was updated." : "Your organization membership was removed.");
      else reload();
    }, role ? "Member role updated." : "Member access removed.", "The membership change could not be confirmed.");
  }

  return <>
    <Members data={load.data.members} organization={organization} workspace={workspace} actorId={actorId}
      disabled={actions.disabled} update={update} />
    <Invitations data={load.data.invitations} organization={organization} workspace={workspace} disabled={actions.disabled}
      send={(email, role, form) => actions.act(async () => {
        await team.invite(email, role);
        form.reset();
        reload();
      }, "Invitation request accepted. Check the invitation list for its status.", "The invitation request could not be confirmed.", reload)}
      change={(invitation, action) => actions.act(async () => {
        await team.invitationAction(invitation.id, action);
        reload();
      }, action === "revoke" ? "Invitation revoked." : "Invitation resend requested.",
      "The invitation change could not be confirmed.", reload)} />
  </>;
}
