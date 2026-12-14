import { readDatabaseEndpoint, readDatabaseTuning } from "@marketing/config";
import { createPrimaryConnection } from "./connection.ts";
import { failure } from "./errors.ts";
import { createOAuthTransactionStore } from "./oauth-transactions.ts";
import type { OAuthProviderBinding } from "./oauth-transactions.ts";

/** Test-only access to the private transaction store on a disposable control primary. */
export function createSyntheticOAuthStore(env: NodeJS.ProcessEnv, binding: OAuthProviderBinding, verifierKey: Uint8Array) {
  if (process.env.NODE_ENV !== "test" || env.NODE_ENV !== "test" || binding.provider !== "synthetic") {
    throw failure("configuration");
  }
  const endpoint = readDatabaseEndpoint(env, "DATABASE_URL");
  if (new URL(endpoint.connectionString).hostname !== "127.0.0.1") throw failure("configuration");
  const control = createPrimaryConnection(endpoint, readDatabaseTuning(env));
  const store = createOAuthTransactionStore(control, binding, verifierKey);
  return {
    start: store.start,
    async claim(...args: Parameters<typeof store.claim>) {
      return (await store.claim(...args))?.intentId ?? null;
    },
    cancel: store.cancel,
    finish: store.finish,
    close: control.close,
  };
}
