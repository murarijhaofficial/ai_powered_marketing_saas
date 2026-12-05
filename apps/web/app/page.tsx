import { readWebEnv } from "@marketing/config";
import { connection } from "next/server";
import { WorkspaceShell } from "./workspace-shell";

export default async function Home() {
  await connection();
  const { APP_NAME, API_ORIGIN } = readWebEnv(process.env);
  return <WorkspaceShell name={APP_NAME} apiOrigin={API_ORIGIN} />;
}
