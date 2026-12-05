import type { FormEvent } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { RequestError } from "./workspace-api";

export function Field({ label, name, type = "text", autoComplete, hint, error, initial, readOnly }: {
  label: string; name: string; type?: string; autoComplete?: string; hint?: string | undefined; error?: string | undefined;
  initial?: string | undefined; readOnly?: boolean;
}) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const password = type === "password";

  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      <div className={password ? "password-field" : undefined}>
        <input id={id} name={name} type={visible ? "text" : type} autoComplete={autoComplete}
          required defaultValue={initial} readOnly={readOnly} spellCheck={type === "text" ? undefined : false}
          aria-invalid={Boolean(error)} aria-describedby={error || hint ? id + "-help" : undefined} />
        {password && <button className="password-toggle" type="button" aria-controls={id}
          aria-label={(visible ? "Hide " : "Show ") + label.toLowerCase()}
          onClick={() => setVisible(!visible)}>{visible ? "Hide" : "Show"}</button>}
      </div>
      {(error || hint) && <p id={id + "-help"} className={error ? "field-error" : "field-hint"}
        role={error ? "alert" : undefined}>{error || hint}</p>}
    </div>
  );
}

export function FormFeedback({ error, status }: { error?: string; status?: string }) {
  return <>
    {error && <p className="notice" role="alert">{error}</p>}
    {status && <p className="success-notice" role="status">{status}</p>}
  </>;
}

function waitUntil(cause: unknown) {
  if (!(cause instanceof RequestError) || !cause.retryAfter) return 0;
  const value = cause.retryAfter;
  if (/^\d+$/.test(value)) return Date.now() + Number(value) * 1000;
  return Date.parse(value) || 0;
}

export function useRetryWait() {
  const [deadline, setDeadline] = useState(0);
  useEffect(() => {
    if (!deadline) return;
    const timer = window.setTimeout(() => setDeadline(0), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline]);
  return { waiting: Boolean(deadline), defer: (cause: unknown) => setDeadline(waitUntil(cause)) };
}

export function useFormSubmission() {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  async function submit(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, submit };
}

export function focusField(event: FormEvent<HTMLFormElement>, name: string) {
  const element = event.currentTarget.elements.namedItem(name);
  if (element instanceof HTMLElement) element.focus();
}
