export type HealthResponse =
  | { service: "api" | "web" | "worker"; status: "ok" }
  | { service: "api"; status: "ready" | "unavailable" };

export interface ApiError {
  error: {
    code: "NOT_FOUND" | "INTERNAL_ERROR" | "INVALID_REQUEST" | "INVALID_CREDENTIALS" |
      "UNAUTHENTICATED" | "CSRF_REJECTED" | "RATE_LIMITED";
    message: string;
    requestId: string;
  };
}

export const healthHeaders = { "Cache-Control": "no-store" } as const;
