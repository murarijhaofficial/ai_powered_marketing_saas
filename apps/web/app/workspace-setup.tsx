import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { Field, focusField } from "./form-controls";
import { normalizeName } from "./form-validation";
import type { Scope } from "./provisioning";

const labels = {
  organization: { title: "Create your organization", label: "Organization name", submit: "Create organization" },
  workspace: { title: "Create your first workspace", label: "Workspace name", submit: "Create workspace" },
};

export function Setup({ organizationName, canCreate, hasWorkspaces, pendingName, busy, waiting, onCreate }: {
  organizationName: string | undefined; canCreate: boolean; hasWorkspaces: boolean; pendingName: string | undefined;
  busy: boolean; waiting: boolean; onCreate: (scope: Scope, name: string) => void;
}) {
  const [welcome, setWelcome] = useState(!organizationName && !pendingName);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const scope = organizationName ? "workspace" : "organization";
  const { title, label, submit } = labels[scope];

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = normalizeName(String(new FormData(event.currentTarget).get("name") ?? ""));
    if (!name) {
      setError("Enter a name of up to 120 characters.");
      focusField(event, "name");
      return;
    }
    setError("");
    onCreate(scope, name);
  }

  return (
    <section className="state-panel setup-panel" aria-labelledby="setup-title">
      <span className="workspace-icon" aria-hidden="true"><span /></span>
      {welcome ? <>
        <h2 id="setup-title">Welcome to your marketing workspace</h2>
        <p>Create an organization to manage your workspaces and team access.</p>
        <button className="button primary" type="button" onClick={() => {
          setWelcome(false);
          requestAnimationFrame(() => heading.current?.focus());
        }}>Get started</button>
      </> : hasWorkspaces && !pendingName ? <>
        <h2 id="setup-title">Choose a workspace</h2>
        <p>Use the workspace switcher to open one of your workspaces.</p>
      </> : !canCreate ? <>
        <h2 id="setup-title">No workspaces available</h2>
        <p>Ask an organization owner or admin for workspace access, or select another organization.</p>
      </> : <>
        <h2 id="setup-title" tabIndex={-1} ref={heading}>{title}</h2>
        <p>{pendingName ? "Continue the setup you already started." : organizationName
          ? "Give your team a place to organize its marketing work." : "Use the name of your business, agency, or team."}</p>
        <form className="flow-form" noValidate onSubmit={create}>
          <Field key={pendingName ?? scope} label={label} name="name" initial={pendingName} readOnly={Boolean(pendingName)} error={error} />
          <button className="button primary" type="submit" disabled={busy || waiting}>
            {busy ? "Working…" : pendingName ? "Retry setup" : submit}
          </button>
        </form>
      </>}
    </section>
  );
}
