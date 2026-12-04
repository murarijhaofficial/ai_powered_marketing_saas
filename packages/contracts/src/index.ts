export type HealthResponse =
  | { service: "api" | "web" | "worker"; status: "ok" }
  | { service: "api"; status: "ready" | "unavailable" };

export interface ApiError {
  error: {
    code: "NOT_FOUND" | "INTERNAL_ERROR";
    message: string;
    requestId: string;
  };
}

export const healthHeaders = { "Cache-Control": "no-store" } as const;
