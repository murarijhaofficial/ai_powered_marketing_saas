import { notFound } from "next/navigation";
import { isSettingsSection } from "../sections";

export default async function SettingsPage({ params }: { params: Promise<{ section: string }> }) {
  const { section } = await params;
  if (!isSettingsSection(section)) notFound();
  return null;
}
