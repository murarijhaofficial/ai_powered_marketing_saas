import type { ReactNode } from "react";

interface AppShellProps {
  name: string;
  children: ReactNode;
}

export function AppShell({ name, children }: AppShellProps) {
  return (
    <>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="masthead">
        <span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
        <span>{name}</span>
      </header>
      <main className="workspace" id="main-content" tabIndex={-1}>
        {children}
      </main>
    </>
  );
}
