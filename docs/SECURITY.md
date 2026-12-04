# Security baseline
Threat model: cross-tenant access, account takeover, OAuth theft, webhook forgery/replay, duplicate publishing, malicious media, prompt injection, unauthorized spend, supply-chain compromise. Deny by default. Use maintained auth library, secure HttpOnly cookies, CSRF protection, strict origin allowlist, session revocation, MFA before public launch, verified email and throttled recovery. Enforce RBAC and resource authorization on every service call; no client-provided tenant trust. RLS defense in depth. Encrypt provider tokens with authenticated encryption and versioned keys; use managed KMS before broad production launch. No secrets in browser, logs, fixtures or AI context. OAuth state single-use, PKCE where supported, exact redirects. Verify provider-specific webhook authentication against raw body; dedupe and cap request sizes. Validate uploads, quarantine, scan, restrict remote fetches and block private addresses. Use parameterized queries, CSP, security headers, dependency scanning and secret scanning. Audit sensitive actions with redacted payloads. Consent, retention, export and deletion workflows. AI tools scoped to user permissions; external tool output untrusted. Financial/publishing approval bound to exact payload, actor, target, expiry and one-time execution; edits invalidate approval. Emergency disable switches per provider/workspace. No arbitrary SQL or shell MCP tools. Test IDOR, RLS isolation, replay, CSRF, rate limits, token revocation, queue recovery and ambiguous external writes. Production launch requires independent review and restore exercise.

## Password authentication and sessions

Set `AUTH_ORIGIN` to the exact browser origin and `AUTH_RATE_LIMIT_KEY` to a shared, randomly generated 32-byte hex key to enable auth on the API. Use HTTPS on the web and API under the same site or serve the API through the browser's origin. Browser calls include credentials. If a managed proxy supplies the client address, configure only its trusted forwarding IPs in `AUTH_TRUSTED_PROXIES`. The default uses the socket peer.

All auth endpoints live under `/v1/auth`. POSTs require the configured `Origin` and `X-CSRF-Protection: 1`. The two credential endpoints accept JSON with `email` and `password`.

| Method and path | Behavior |
| --- | --- |
| POST `/register` | Returns `202` for valid new and duplicate requests. New actors start without tenant memberships. |
| POST `/login` | Sets a fresh session cookie and returns `204` after a valid credential check. Invalid account, password and disabled-account cases return the same `401`. |
| GET `/session` | Returns the authenticated actor ID or `401`. |
| POST `/rotate` | Replaces the current session cookie and invalidates the old token. Returns `204` or `401`. |
| POST `/logout` | Revokes the presented session and clears the cookie. Returns `204`. |
| POST `/logout-all` | Revokes every session for the authenticated actor and clears the cookie. Returns `204` or `401`. |

The API hashes passwords with Node's asynchronous scrypt and a random salt. It applies the same scrypt work for unknown and disabled accounts. Credential endpoints share fixed 15-minute address and account counters across API instances, with separate counters per endpoint. Each instance caps concurrent password work at two requests. [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

The `__Host-session` cookie is Secure, HttpOnly, SameSite=Lax and host-only. The control primary stores only the SHA-256 digest of a 256-bit random token. Use `/rotate` before the 30-minute session expiry to extend it up to the original 12-hour deadline. Workspace handlers pass the cookie digest to `transactionForSession`, which resolves the actor and verifies workspace permissions on the control primary before routing to the existing tenant transaction and RLS checks.

The restricted runtime can execute the auth routines and cannot directly query or modify the auth tables. Authentication audit rows record the event, timestamp, optional actor ID and server-generated request ID. The control owner should periodically prune expired sessions and rate windows older than the previous 15-minute window, and apply the approved retention policy to audit events. Email verification, account recovery and MFA remain public-launch requirements.
