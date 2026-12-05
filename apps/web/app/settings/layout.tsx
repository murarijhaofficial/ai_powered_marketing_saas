import { readWebEnv } from "@marketing/config";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { SettingsShell } from "./settings-shell";

export default async function SettingsLayout({ children }: { children: ReactNode }) {
  await connection();
  const { APP_NAME, API_ORIGIN } = readWebEnv(process.env);
  return <SettingsShell name={APP_NAME} apiOrigin={API_ORIGIN}>{children}</SettingsShell>;
}
