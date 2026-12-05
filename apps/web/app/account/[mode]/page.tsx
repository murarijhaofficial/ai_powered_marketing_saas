import { readWebEnv } from "@marketing/config";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { AccountFlow } from "../account-flow";
import { isAccountMode } from "../account-mode";

export default async function AccountPage({ params }: { params: Promise<{ mode: string }> }) {
  await connection();
  const { mode } = await params;
  if (!isAccountMode(mode)) notFound();
  const { APP_NAME, API_ORIGIN } = readWebEnv(process.env);
  return <AccountFlow name={APP_NAME} origin={API_ORIGIN} mode={mode} />;
}
