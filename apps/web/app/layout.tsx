import { readWebEnv } from "@marketing/config";
import { AppShell } from "@marketing/ui";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

const { APP_NAME } = readWebEnv(process.env);

export const metadata: Metadata = {
  title: APP_NAME,
  description: "The foundation for your marketing workspace.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AppShell name={APP_NAME}>{children}</AppShell>
      </body>
    </html>
  );
}
