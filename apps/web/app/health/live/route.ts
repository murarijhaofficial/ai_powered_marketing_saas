import { healthHeaders } from "@marketing/contracts";
import type { HealthResponse } from "@marketing/contracts";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json(
    { service: "web", status: "ok" } satisfies HealthResponse,
    { headers: healthHeaders },
  );
}
