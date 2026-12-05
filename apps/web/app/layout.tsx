import { readWebEnv } from "@marketing/config";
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
        {children}
      </body>
    </html>
  );
}
