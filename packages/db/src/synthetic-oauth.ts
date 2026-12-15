import { readDatabaseEndpoint, readDatabaseTuning } from "@marketing/config";
import { createPrimaryConnection } from "./connection.ts";
import { failure } from "./errors.ts";
import { createOAuthTransactionStore } from "./oauth-transactions.ts";
import type { OAuthProviderBinding } from "./oauth-transactions.ts";
import { createSyntheticCodeExchange } from "./oauth-token-exchange.ts";
import type { OAuthTokenTransport } from "./oauth-token-exchange.ts";

const fixtureTransport: OAuthTokenTransport = async () => Response.json({ access_token: "synthetic-access",
  token_type: "Bearer", expires_in: 60, scope: "profile", account_id: "synthetic-account" });

/** Test-only access to the private transaction store on a disposable control primary. */
export function createSyntheticOAuthStore(env: NodeJS.ProcessEnv, binding: OAuthProviderBinding, verifierKey: Uint8Array,
  transport: OAuthTokenTransport = fixtureTransport) {
  if (process.env.NODE_ENV !== "test" || env.NODE_ENV !== "test" || binding.provider !== "synthetic") {
    throw failure("configuration");
  }
  const endpoint = readDatabaseEndpoint(env, "DATABASE_URL");
  if (new URL(endpoint.connectionString).hostname !== "127.0.0.1") throw failure("configuration");
  const control = createPrimaryConnection(endpoint, readDatabaseTuning(env));
  const store = createOAuthTransactionStore(control, binding, verifierKey);
  return {
    start: store.start,
    exchange: createSyntheticCodeExchange(store, binding, transport),
    cancel: store.cancel,
    close: control.close,
  };
}
