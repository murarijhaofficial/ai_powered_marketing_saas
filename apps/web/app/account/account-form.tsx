import { useState } from "react";
import type { FormEvent } from "react";
import { Field, focusField, FormFeedback, useFormSubmission, useRetryWait } from "../form-controls";
import { emailError, passwordError } from "../form-validation";
import { RequestError } from "../workspace-api";

type FormMode = "signin" | "register" | "forgot" | "reset";
const labels = {
  signin: ["Sign in", "Signing in…"],
  register: ["Create account", "Creating account…"],
  forgot: ["Send reset link", "Requesting link…"],
  reset: ["Set new password", "Updating password…"],
} as const;

export function accountError(cause: unknown, fallback: string) {
  if (cause instanceof RequestError) {
    if (cause.status === 429) return "Too many attempts. Try again after the waiting period.";
    if (cause.status === 503) return "This service is temporarily unavailable. Try again shortly.";
    if (cause.status === 403) return "Your request could not be authorized. Open this page from the app and try again.";
  }
  return fallback;
}

export function AccountForm({ mode, action, expired }: {
  mode: FormMode;
  action: (email: string, password: string) => Promise<void>;
  expired?: () => void;
}) {
  const [field, setField] = useState({ name: "", message: "" });
  const [error, setError] = useState("");
  const { busy, submit } = useFormSubmission();
  const { waiting, defer } = useRetryWait();
  const newPassword = mode === "register" || mode === "reset";
  const asksEmail = mode !== "reset";
  const asksPassword = mode !== "forgot";

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || waiting) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const email = String(fields.get("email") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    const checks = [
      { name: "email", message: asksEmail ? emailError(email) : "" },
      { name: "password", message: asksPassword ? passwordError(password, newPassword) : "" },
      { name: "confirm", message: newPassword && password !== fields.get("confirm") ? "Passwords must match." : "" },
    ];
    const invalid = checks.find(({ message }) => message);
    setError("");
    if (invalid) {
      setField(invalid);
      focusField(event, invalid.name);
      return;
    }
    setField({ name: "", message: "" });
    void submit(async () => {
      for (const name of ["password", "confirm"]) {
        const input = form.elements.namedItem(name);
        if (input instanceof HTMLInputElement) input.value = "";
      }
      try {
        await action(email, password);
      } catch (cause) {
        defer(cause);
        if (cause instanceof RequestError) {
          if (cause.status === 401 && mode === "signin") return setError("Invalid email or password.");
          if (mode === "reset" && (cause.status === 400 || cause.status === 404)) return expired?.();
          if (cause.status === 400) return setError("Check the information you entered and try again.");
        }
        setError(accountError(cause, "The request could not be completed. Try again."));
      }
    });
  }

  return (
    <form className="flow-form" noValidate onSubmit={onSubmit}>
      <FormFeedback error={error} />
      <fieldset disabled={busy} className="flow-fields">
        {asksEmail && <Field name="email" label="Email address" type="email" autoComplete="username"
          error={field.name === "email" ? field.message : undefined} />}
        {asksPassword && <Field name="password" label={mode === "reset" ? "New password" : "Password"} type="password"
          autoComplete={newPassword ? "new-password" : "current-password"} hint={newPassword ? "At least 15 characters." : undefined}
          error={field.name === "password" ? field.message : undefined} />}
        {newPassword && <Field name="confirm" label="Confirm password" type="password" autoComplete="new-password"
          error={field.name === "confirm" ? field.message : undefined} />}
        <button className="button primary" disabled={waiting} type="submit">{labels[mode][busy ? 1 : 0]}</button>
      </fieldset>
    </form>
  );
}
