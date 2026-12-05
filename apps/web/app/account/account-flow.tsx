"use client";

import { AppShell } from "@marketing/ui";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AccountForm, accountError } from "./account-form";
import { FormFeedback, useFormSubmission, useRetryWait } from "../form-controls";
import { createWorkspaceApi, RequestError } from "../workspace-api";
import type { Mode } from "./account-mode";

function AccountCard({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  const previous = useRef(title);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (previous.current === title) return;
    previous.current = title;
    heading.current?.focus();
  }, [title]);

  return (
    <section className="account-card" aria-labelledby="account-title">
      <header><h1 id="account-title" tabIndex={-1} ref={heading}>{title}</h1><p>{description}</p></header>
      {children}
    </section>
  );
}

export function AccountFlow({ name, origin, mode }: { name: string; origin: string | undefined; mode: Mode }) {
  const api = useMemo(() => origin ? createWorkspaceApi(origin) : undefined, [origin]);
  const token = useRef<string | null>(null);
  const initialLink = useRef<"valid" | "invalid" | "absent" | undefined>(undefined);
  const [link, setLink] = useState<"loading" | "valid" | "invalid" | "absent">("loading");
  const [session, setSession] = useState<"loading" | "active" | "out" | "error">("loading");
  const [refresh, setRefresh] = useState(0);
  const [complete, setComplete] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const { busy, submit } = useFormSubmission();
  const { waiting, defer } = useRetryWait();

  useEffect(() => {
    if (mode !== "verify-email" && mode !== "reset-password") return;
    const controller = new AbortController();
    const { signal } = controller;
    function capture() {
      const fragment = location.hash.slice(1);
      const proof = new URLSearchParams(fragment).get("token");
      token.current = proof && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(proof) ? proof : null;
      if (location.hash || location.search) history.replaceState(history.state, "", location.pathname);
      return token.current ? "valid" : fragment ? "invalid" : "absent";
    }
    function changeLink() {
      setLink(capture());
      setComplete(false);
      setError("");
      setStatus("");
    }
    async function restore() {
      initialLink.current ??= capture();
      const capturedLink = initialLink.current;
      await Promise.resolve();
      if (!signal.aborted) setLink((current) => current === "loading" ? capturedLink : current);
      if (mode !== "verify-email" || !api || signal.aborted) return;
      try {
        await api.session(signal);
        if (!signal.aborted) setSession("active");
      } catch (cause) {
        if (!signal.aborted) setSession(cause instanceof RequestError && cause.status === 401 ? "out" : "error");
      }
    }
    window.addEventListener("hashchange", changeLink);
    void restore();
    return () => {
      controller.abort();
      window.removeEventListener("hashchange", changeLink);
    };
  }, [api, mode, refresh]);

  function invalidate() {
    token.current = null;
    setLink("invalid");
  }

  function verification(redeem: boolean) {
    if (!api || waiting) return;
    void submit(async () => {
      setError("");
      setStatus("");
      const proof = token.current;
      try {
        if (redeem && proof) {
          await api.session();
          await api.verifyEmail(proof);
          if (token.current !== proof) return;
          token.current = null;
          setComplete(true);
        } else {
          await api.session();
          await api.requestVerification();
          setStatus("If your address still needs verification, check your inbox. A recent request may already be on its way.");
        }
      } catch (cause) {
        if (redeem && token.current !== proof) return;
        defer(cause);
        if (cause instanceof RequestError && cause.status === 401) {
          setSession("out");
          setError("Your session has ended. Sign in to continue.");
        } else if (redeem && cause instanceof RequestError && [400, 404].includes(cause.status)) {
          // Redemption can also return 404 if the session ended after the initial check.
          try {
            await api.session();
            if (token.current === proof) invalidate();
          } catch (sessionError) {
            if (sessionError instanceof RequestError && sessionError.status === 401) {
              setSession("out");
              setError("Your session has ended. Sign in to continue.");
            } else {
              setError(accountError(sessionError, "Your session could not be checked. Try again."));
            }
          }
        } else {
          setError(accountError(cause, "Verification could not be completed. Try again."));
        }
      }
    });
  }

  function content() {
    if (!api) return <AccountCard title="Account service unavailable" description="The account service is not configured." />;
    if (mode === "register") {
      return complete ? <AccountCard title="Continue to sign in"
        description="Use your email and password to sign in, then request an email verification link.">
        <Link prefetch={false} className="button primary action-link" href="/">Sign in</Link>
      </AccountCard> : <AccountCard title="Create your account" description="Set up an account for your marketing workspace.">
        <AccountForm mode="register" action={async (email, password) => {
          await api.register(email, password);
          setComplete(true);
        }} />
        <Link prefetch={false} className="quiet-link" href="/">Already have an account? Sign in</Link>
      </AccountCard>;
    }
    if (mode === "forgot-password") {
      return <AccountCard title={complete ? "Check your inbox" : "Forgot your password?"}
        description={complete ? "If an account exists for that address, a password reset link will be sent." : "Enter the email address associated with your account."}>
        {!complete && <AccountForm mode="forgot" action={async (email) => {
          await api.forgotPassword(email);
          setComplete(true);
        }} />}
        <Link prefetch={false} className="quiet-link" href="/">Back to sign in</Link>
      </AccountCard>;
    }
    if (mode === "reset-password") {
      if (complete) return <AccountCard title="Password updated" description="Your previous sessions have ended. Sign in with your new password.">
        <Link prefetch={false} className="button primary action-link" href="/">Sign in</Link>
      </AccountCard>;
      if (link === "loading") return <p className="state-panel" role="status">Opening your reset link…</p>;
      if (link !== "valid") return <AccountCard title="Reset link unavailable" description="This link is invalid, expired, or already used. Request a new link to continue.">
        <Link prefetch={false} className="button primary action-link" href="/account/forgot-password">Request a new link</Link>
      </AccountCard>;
      return <AccountCard title="Set a new password" description="Choose a new password for your account.">
        <AccountForm mode="reset" expired={invalidate} action={async (_email, password) => {
          const proof = token.current;
          if (!proof) return invalidate();
          try {
            await api.resetPassword(proof, password);
          } catch (cause) {
            if (token.current === proof) throw cause;
            return;
          }
          if (token.current !== proof) return;
          token.current = null;
          setComplete(true);
        }} />
      </AccountCard>;
    }
    if (complete) return <AccountCard title="Email verified" description="Your account email has been confirmed.">
      <Link prefetch={false} className="button primary action-link" href="/">Continue to workspace</Link>
    </AccountCard>;
    if (session === "loading" || link === "loading") return <p className="state-panel" role="status">Checking your session…</p>;
    if (session === "error") return <AccountCard title="Session unavailable" description="Your session could not be checked.">
      <button className="button secondary" type="button" onClick={() => {
        setSession("loading");
        setRefresh((value) => value + 1);
      }}>Try again</button>
    </AccountCard>;
    if (session === "out") return <AccountCard title="Sign in to verify" description="Use the account that received the verification email.">
      <FormFeedback error={error} />
      <AccountForm mode="signin" action={async (email, password) => {
        await api.login(email, password);
        setError("");
        setSession("active");
      }} />
      <Link prefetch={false} className="quiet-link" href="/account/forgot-password">Forgot password?</Link>
    </AccountCard>;
    return <AccountCard title={link === "invalid" ? "Verification link unavailable" : "Verify your email"}
      description={link === "invalid" ? "This link is invalid, expired, or already used. Request a fresh link to continue."
        : link === "valid" ? "Confirm this email address for your signed-in account." : "Send a verification link to the email address on your account."}>
      <FormFeedback error={error} status={status} />
      {link === "valid" && <button className="button primary" type="button" disabled={busy || waiting}
        onClick={() => verification(true)}>{busy ? "Working…" : "Verify email"}</button>}
      <button className={link === "valid" ? "button secondary" : "button primary"} type="button"
        disabled={busy || waiting} onClick={() => verification(false)}>
        {busy ? "Working…" : status || link !== "absent" ? "Resend verification email" : "Send verification email"}
      </button>
      <Link prefetch={false} className="quiet-link" href="/">Back to workspace</Link>
    </AccountCard>;
  }

  return <AppShell name={name} header={<Link prefetch={false} className="quiet-link" href="/">Workspace</Link>}>{content()}</AppShell>;
}
