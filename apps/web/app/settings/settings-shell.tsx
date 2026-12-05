"use client";

import { useSelectedLayoutSegment } from "next/navigation";
import type { ReactNode } from "react";
import { WorkspaceShell } from "../workspace-shell";
import { isSettingsSection } from "./sections";

export function SettingsShell({ children, name, apiOrigin }: {
  children: ReactNode; name: string; apiOrigin: string | undefined;
}) {
  const section = useSelectedLayoutSegment();
  return <>
    {children}
    {section && isSettingsSection(section) && <WorkspaceShell name={name} apiOrigin={apiOrigin} settings={section} />}
  </>;
}
