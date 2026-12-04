export type DatabaseErrorCategory = "connection" | "timeout" | "conflict" | "constraint" | "permission" |
  "read_only" | "tenant_context" | "unknown_tenant" | "stale_route" | "schema_version" |
  "configuration" | "unavailable" | "cross_shard" | "unexpected" | "unauthenticated" | "not_found" |
  "forbidden" | "idempotency_conflict" | "last_owner" | "provisioning_unavailable";

const managementErrors: Readonly<Record<string, DatabaseErrorCategory>> = {
  P0301: "unauthenticated", P0302: "not_found", P0303: "forbidden",
  P0304: "idempotency_conflict", P0305: "last_owner", P0306: "provisioning_unavailable",
};

export class DatabaseFailure extends Error {
  readonly category: DatabaseErrorCategory;

  constructor(category: DatabaseErrorCategory) {
    super(`Database operation failed (${category})`);
    this.name = "DatabaseFailure";
    this.category = category;
  }
}

export function failure(category: DatabaseErrorCategory) {
  return new DatabaseFailure(category);
}

export function databaseError(error: unknown): DatabaseFailure {
  if (error instanceof DatabaseFailure) return error;
  let candidate = error;
  for (let depth = 0; candidate !== null && typeof candidate === "object" && depth < 4; depth++) {
    if (candidate instanceof DatabaseFailure) return candidate;
    const code = "code" in candidate ? candidate.code : undefined;
    if (typeof code === "string") {
      if (Object.hasOwn(managementErrors, code)) return failure(managementErrors[code]!);
      if (code === "25006") return failure("read_only");
      if (code === "42501" || code.startsWith("28")) return failure("permission");
      if (code.startsWith("23")) return failure("constraint");
      if (code === "40001" || code === "40P01") return failure("conflict");
      if (["57014", "55P03", "ETIMEDOUT"].includes(code)) return failure("timeout");
      if (["42P01", "42703", "42883", "3F000"].includes(code)) return failure("schema_version");
      if (code.startsWith("08") || ["57P01", "57P02", "57P03", "57P05", "53300", "ENOTFOUND",
        "ECONNRESET", "ECONNREFUSED", "EPIPE", "EAI_AGAIN"].includes(code)) return failure("connection");
    }
    const message = "message" in candidate ? candidate.message : undefined;
    if (message === "Query read timeout" || message === "timeout exceeded when trying to connect") return failure("timeout");
    if (message === "Connection terminated unexpectedly" || message === "Connection terminated" ||
      message === "Connection terminated due to connection timeout") return failure("connection");
    candidate = "cause" in candidate ? candidate.cause : undefined;
  }
  return failure("unexpected");
}
