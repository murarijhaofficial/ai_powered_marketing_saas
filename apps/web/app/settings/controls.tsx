"use client";

import { useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { accountError } from "../account/account-form";
import { Field, focusField, useFormSubmission, useRetryWait } from "../form-controls";
import { normalizeName } from "../form-validation";
import { ProvisioningBusy } from "../provisioning";
import { RequestError } from "../workspace-api";

export function useSettingsActions(accessChanged: (message: string) => void, { busy, submit }: ReturnType<typeof useFormSubmission>) {
  const { waiting, defer } = useRetryWait();
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  function act(action: () => Promise<void>, success: string, fallback: string, onFailure?: () => void) {
    if (waiting) return;
    void submit(async () => {
      setStatus("");
      setError("");
      try {
        await action();
        setStatus(success);
      } catch (cause) {
        if (cause instanceof RequestError && [401, 403, 404].includes(cause.status)) {
          accessChanged(cause.status === 401 ? "Your session has ended. Sign in to continue." :
            "This action is no longer available. Your access has been refreshed.");
          return;
        }
        onFailure?.();
        defer(cause);
        setError(cause instanceof RequestError && cause.code === "LAST_OWNER" ?
          "Keep at least one active organization owner. Assign another owner before making this change." :
          cause instanceof ProvisioningBusy ? "A create request is running in another tab. Try again when it finishes." :
          accountError(cause, fallback));
      }
    });
  }

  return { disabled: busy || waiting, busy, status, error, act };
}

export type SettingsActions = ReturnType<typeof useSettingsActions>;

export function NameForm({ label, initial, pending, button, disabled, onSave }: {
  label: string; initial?: string | undefined; pending?: boolean; button: string; disabled: boolean;
  onSave: (name: string, form: HTMLFormElement) => void;
}) {
  const [error, setError] = useState("");
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = normalizeName(String(new FormData(form).get("name") ?? ""));
    if (!name) {
      setError("Enter a name of up to 120 characters.");
      focusField(event, "name");
      return;
    }
    setError("");
    if (!disabled) onSave(name, form);
  }
  return <form className="settings-form" onSubmit={save} noValidate>
    <Field label={label} name="name" initial={initial} readOnly={Boolean(pending)} error={error} />
    <button className="button secondary" type="submit" disabled={disabled}>{pending ? "Retry creation" : button}</button>
  </form>;
}

export function ConfirmAction({ label, title, description, disabled, onConfirm }: {
  label: string; title: string; description: string; disabled: boolean; onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();

  return <>
    <button className="button danger" type="button" disabled={disabled} onClick={() => {
      dialog.current?.showModal();
      cancel.current?.focus();
    }}>{label}</button>
    <dialog className="settings-dialog" ref={dialog} aria-labelledby={id + "-title"} aria-describedby={id + "-description"}>
      <h2 id={id + "-title"}>{title}</h2>
      <p id={id + "-description"}>{description}</p>
      <div className="settings-actions">
        <button className="button secondary" type="button" ref={cancel} onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="button danger" type="button" disabled={disabled} onClick={() => {
          dialog.current?.close();
          onConfirm();
        }}>{label}</button>
      </div>
    </dialog>
  </>;
}

export function DataTable({ title, columns, children }: { title: string; columns: string[]; children: ReactNode }) {
  return <div className="table-scroll" role="region" aria-label={title} tabIndex={0}>
    <table className="settings-table" aria-label={title}>
      <thead><tr>{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

export function SettingsLoading({ label }: { label: string }) {
  return <div role="status" className="settings-loading">
    <span>{label}</span>
    <span className="settings-skeleton" aria-hidden="true" />
  </div>;
}

export function Indicator({ value }: { value: string }) {
  return <span className="settings-indicator" data-value={value}>{value}</span>;
}
