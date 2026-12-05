import type { ReactNode } from "react";

interface AppShellProps {
  name: string;
  children: ReactNode;
  navigation?: ReactNode;
  header?: ReactNode;
}

export function AppShell({ name, children, navigation, header }: AppShellProps) {
  return (
    <div className={navigation ? "app-shell" : "app-shell public-shell"}>
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="masthead">
        <span className="brand"><span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>{name}</span>
        {header}
      </header>
      {navigation && <aside className="sidebar">{navigation}</aside>}
      <main className="workspace" id="main-content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
