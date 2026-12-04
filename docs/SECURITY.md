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

## Organization and workspace management

Use the session cookie on all routes. POST and PATCH require the configured origin and `X-CSRF-Protection: 1`. Create and rename bodies are JSON with one `name` field. Names are trimmed, Unicode-normalized and limited to 120 characters. Both create routes require a non-zero UUID in `Idempotency-Key`. Reuse the same key and normalized name on retry. Keys belong to the actor for organization creation and to the actor and organization for workspace creation. Reusing a key with a different name returns `409 IDEMPOTENCY_CONFLICT`.

| Method and path | Behavior |
| --- | --- |
| GET or POST `/v1/organizations` | List the actor's ready organizations or create an organization with the actor as owner. |
| GET or PATCH `/v1/organizations/{orgId}` | Read an organization as an active member or rename it as an owner or admin. |
| GET or POST `/v1/organizations/{orgId}/workspaces` | List accessible ready workspaces or provision a workspace as an owner or admin. |
| GET or PATCH `/v1/organizations/{orgId}/workspaces/{workspaceId}` | Read an accessible workspace or rename it as an owner or admin. |
| POST `/v1/organizations/{orgId}/workspaces/{workspaceId}/switch` | Verify membership, the primary assignment and the workspace row with RLS, then save the selection on the current session. |
| GET `/v1/workspace-context` | Return the selected workspace or `{"workspace":null}` when the selection is absent or no longer authorized. |
| PATCH `/v1/organizations/{orgId}/memberships/{actorId}` | An owner can change an existing active member's `role` to `owner`, `admin` or `member`, or revoke membership by setting `role` to `null`. The database rejects changes that would remove the last active owner. |

Lists accept an optional `after` UUID and return up to 100 `items` and a `nextCursor`. Successful creates, including retries, return `201` and a resource URL in `Location`. Missing or inaccessible resources return `404`. An active member who lacks management rights receives `403`. The switch selection is a session preference. Every tenant operation still goes through session authorization, the shard routing fence and RLS.

An organization reservation commits its owner, paused assignment and audit entry in one control transaction. New assignments prefer the active shard with the fewest assignments among configured primaries that pass the live checks. A separate shard transaction creates the organization route or workspace. The control primary publishes the matching reservation after that commit. Unpublished resources stay hidden. Control records progress as `pending`, `failed` or `ready` and audits reservations, recorded failures, publication, role changes, renames and workspace switches.

On `503`, retry the create with the same session actor, key and name after `Retry-After`. A failed shard call records `failed` when the control primary is reachable. If the shard commits but publication fails, the control row can remain `pending`. Both cases reuse the original resource ID and check the assigned route before publishing. An already committed shard row is safe to replay. If retries continue to fail, use the request ID and tenant audit to locate the reservation, confirm its shard identity and routing version, and restore the assigned primary before retrying. Keep a pending organization's assignment paused until publication succeeds.

## Invitations and membership onboarding

Use the session cookie and the usual origin and CSRF headers for mutations. A scope is either `/v1/organizations/{orgId}` or `/v1/organizations/{orgId}/workspaces/{workspaceId}`.

| Method and path | Behavior |
| --- | --- |
| GET `{scope}/invitations` | Managers list invitation metadata and its pending, expired, accepted or revoked status. |
| POST `{scope}/invitations` | Send to an `email` with a scoped `role`. Returns a generic `202` for new requests and suppressed duplicates. |
| POST `{scope}/invitations/{id}/resend` | Rotate a pending or expired token and restart its expiry. Maximum three total sends per invitation with at least 15 minutes between sends. |
| POST `{scope}/invitations/{id}/revoke` | Revoke an unredeemed invitation. Repeated revocation returns `204`. |
| POST `/v1/invitations/accept` | Redeem a JSON `token` using the signed-in account. Returns `204` for a successful redemption or a valid retry by that recipient. |
| GET `{scope}/memberships` | Managers list active actors and roles. Workspace lists include inherited owners and admins. |
| PATCH `{workspaceScope}/memberships/{actorId}` | Managers change an explicit grant for an organization member to `editor` or `viewer`, or revoke it with `role: null`. |

Both lists use the existing cursor format. Owners and admins can invite organization members and workspace editors or viewers. Only owners can invite admins or change existing organization roles. Ownership is granted through the existing owner-only role change. Workspace grants do not override inherited owner or admin access. Existing grants and organization roles are preserved on acceptance. A workspace invite can onboard an actor without an organization membership as a member with one workspace grant. After organization removal, rejoining requires a fresh organization invitation. Removal revokes explicit workspace grants and invalidates relevant outstanding invitations. Subsequent workspace authorization checks see the revocation on the control primary.

New users register and sign in using the existing auth routes. Existing users sign in with their existing account. Both need a trusted verification record for the exact invited email. Registration creates an unverified credential, and the API has no email verification route. Until a verifier exists, real accounts cannot redeem invitations. Invalid, expired, revoked, mismatched and unverified redemption requests receive the same `404` response.

The control primary stores SHA-256 digests of 256-bit random tokens that expire after 48 hours. Resending invalidates the previous token immediately. Issuance does not look up the recipient's account. Shared PostgreSQL counters limit send and redemption attempts by source address and sending by actor, organization and recipient within an organization. Duplicate creation observes the same per-scope recipient cooldown. Acceptance and its audit event commit with the membership changes. A retry never recreates grants removed after redemption.

The delivery interface passes the token to an in-process adapter only after the control transaction commits. Tests inject a local adapter with no network or HTTP inbox. A server without an injected adapter returns `503` for create and resend. If a delivery call fails after commit, an authorized manager can use the invitation list to find the entry and resend once the cooldown passes.
