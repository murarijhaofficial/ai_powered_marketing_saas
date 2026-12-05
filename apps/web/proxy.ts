import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { readWebEnv } from "@marketing/config";

export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");
  const dev = process.env.NODE_ENV === "development";
  const { API_ORIGIN } = readWebEnv(process.env);
  const policy = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${dev ? " 'unsafe-eval'" : ""}`,
    `style-src 'self'${dev ? " 'unsafe-inline'" : ""}`,
    `connect-src 'self'${API_ORIGIN ? " " + API_ORIGIN : ""}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const headers = new Headers(request.headers);
  headers.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", policy);
  response.headers.set("Cache-Control", "private, no-store");
  if (request.nextUrl.pathname.startsWith("/account/")) response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export const config = { matcher: ["/", "/account/:path*", "/settings/:path*"] };
