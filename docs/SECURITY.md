# Security baseline
Threat model: cross-tenant access, account takeover, OAuth theft, webhook forgery/replay, duplicate publishing, malicious media, prompt injection, unauthorized spend, supply-chain compromise. Deny by default. Use maintained auth library, secure HttpOnly cookies, CSRF protection, strict origin allowlist, session revocation, MFA before public launch, verified email and throttled recovery. Enforce RBAC and resource authorization on every service call; no client-provided tenant trust. RLS defense in depth. Encrypt provider tokens with authenticated encryption and versioned keys; use managed KMS before broad production launch. No secrets in browser, logs, fixtures or AI context. OAuth state single-use, PKCE where supported, exact redirects. Verify provider-specific webhook authentication against raw body; dedupe and cap request sizes. Validate uploads, quarantine, scan, restrict remote fetches and block private addresses. Use parameterized queries, CSP, security headers, dependency scanning and secret scanning. Audit sensitive actions with redacted payloads. Consent, retention, export and deletion workflows. AI tools scoped to user permissions; external tool output untrusted. Financial/publishing approval bound to exact payload, actor, target, expiry and one-time execution; edits invalidate approval. Emergency disable switches per provider/workspace. No arbitrary SQL or shell MCP tools. Test IDOR, RLS isolation, replay, CSRF, rate limits, token revocation, queue recovery and ambiguous external writes. Production launch requires independent review and restore exercise.

## Password authentication and sessions

Set `AUTH_ORIGIN` to the exact browser origin and `AUTH_RATE_LIMIT_KEY` to a shared, randomly generated 32-byte hex key to enable auth on the API. Use HTTPS on the web and API under the same site or serve the API through the browser's origin. Browser calls include credentials. If a managed proxy supplies the client address, configure only its trusted forwarding IPs in `AUTH_TRUSTED_PROXIES` and verify the ingress sanitizes client-supplied forwarding headers. The default uses the socket peer. Address limits group IPv6 clients by /64 and count IPv4-mapped addresses in their IPv4 bucket. [Express proxy configuration](https://expressjs.com/en/guide/behind-proxies/)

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

The restricted runtime can execute the auth routines and cannot directly query or modify the auth tables. Authentication audit rows record the event, timestamp, optional actor ID and server-generated request ID. The control owner should periodically prune expired sessions and rate windows older than the previous 15-minute window, and apply the approved retention policy to audit events. Keep request bodies, cookies, forwarding headers containing personal data, and PostgreSQL bind values out of routine logs across the proxy, API and database.

### MFA and public launch

The F03 identity flows use password authentication and verified email for invitation acceptance. The security baseline requires MFA before public launch. F03.6 defers MFA to that release gate under [D-008](../DECISIONS.md#d-008--require-mfa-before-public-identity-launch). The launch implementation must require recent authentication for enrollment, recovery-code regeneration and disablement. Password-only MFA challenges must be denied on every protected route until the second factor succeeds. The launch review must verify replay protection, session revocation, secret storage and recovery that preserves the second factor.

## Email verification and account recovery

All routes below are POSTs under `/v1/auth` with the configured `Origin` and `X-CSRF-Protection: 1`. Registration leaves the email unverified. Sign in to request the first verification email or a resend.

| Path | Behavior |
| --- | --- |
| `/verification/request` | Uses the session cookie to identify the account and its address. An eligible request returns `202`. Requests during cooldown and requests from verified accounts return the same response. |
| `/verify-email` | Takes a JSON `token` and the session cookie of the account for which it was issued. A successful verification returns `204`. Unusable proofs return `404`. |
| `/forgot-password` | Takes a JSON `email` and returns the same `202` for known and unknown addresses when delivery is configured. |
| `/reset-password` | Takes a JSON `token` and `password`. A successful reset returns `204` and requires signing in again. Unusable proofs return `404`. |

The control primary stores SHA-256 digests of purpose-bound, 256-bit random tokens, with at most one token record per actor and purpose. Verification tokens expire after 24 hours and reset tokens after 30 minutes. Requests can rotate a token after five minutes and invalidate its predecessor. Shared PostgreSQL counters limit requests by source address and by session or normalized address. Redemption is rate limited and rechecks the proof under the existing actor lock. A password reset uses the registration password policy and scrypt and revokes all sessions and any pending verification token in the same transaction as the password update, token consumption and audit event. Password recovery leaves the email verification state as it was.

The API writes the response independently of provider latency or failure. The injected transactional email interface carries the message after commit. Tests use a process-local inbox with no network or public route. The server entry point supplies no email provider, so verification email requests and forgot-password requests return `503` after input checks and rate limiting. If dispatch fails with an adapter configured, the caller can retry after the cooldown. Durable email delivery and a hosted provider remain separate release work.

An email adapter that generates web links uses the configured web origin with `/account/verify-email#token=<token>` or `/account/reset-password#token=<token>`. The browser removes the fragment from the current history entry and keeps the proof in memory until redemption or page exit. The account routes send `Referrer-Policy: no-referrer` and `Cache-Control: private, no-store`. The browser posts the proof to the existing API with credentials and the CSRF header. Verification proofs still require the matching session. If a user reloads a proof page before submitting, they can reopen the email link.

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

Provisioning shares PostgreSQL limits across API instances for each 15-minute window. Each source address can make 60 requests per create endpoint. Each authenticated actor can make 10 organization create requests and 30 workspace create requests. Retries count toward the limits, including requests with a previously used key. On `429`, wait for `Retry-After` and reuse the original key and name.

An organization reservation commits its owner, paused assignment and audit entry in one control transaction. New assignments prefer the active shard with the fewest assignments among configured primaries that pass the live checks. A separate shard transaction creates the organization route or workspace. The control primary publishes the matching reservation after that commit. Unpublished resources stay hidden. Control records progress as `pending`, `failed` or `ready` and audits reservations, recorded failures, publication, role changes, renames and workspace switches.

On `503`, retry the create with the same session actor, key and name after `Retry-After`. A failed shard call records `failed` when the control primary is reachable. If the shard commits but publication fails, the control row can remain `pending`. Both cases reuse the original resource ID and check the assigned route before publishing. An already committed shard row is safe to replay. If retries continue to fail, use the request ID and tenant audit to locate the reservation, confirm its shard identity and routing version, and restore the assigned primary before retrying. Keep a pending organization's assignment paused until publication succeeds.

First-time web setup stores the operation's normalized name and idempotency key under the actor and provisioning scope in the current browser. The record lets that actor retry after a lost response, reload, or sign-in. Workspace setup records the created workspace ID and uses the existing switch endpoint. A matching selection read from the API after reload also confirms completion. Create controls follow the catalog role and Express and PostgreSQL check current access on each request. Browser storage carries no account proof, password, or session token.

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

New users register and sign in using the existing auth routes. Existing users sign in with their existing account. Both must complete email verification for the exact invited address before redeeming the invitation. Invalid, expired, revoked, mismatched and unverified redemption requests receive the same `404` response. [Email verification and recovery](#email-verification-and-account-recovery)

The control primary stores SHA-256 digests of 256-bit random tokens that expire after 48 hours. Resending invalidates the previous token immediately. Issuance does not look up the recipient's account. Shared PostgreSQL counters limit send and redemption attempts by source address and sending by actor, organization and recipient within an organization. Duplicate creation observes the same per-scope recipient cooldown. Acceptance and its audit event commit with the membership changes. A retry never recreates grants removed after redemption.

The delivery interface passes the token to an in-process adapter only after the control transaction commits. Tests inject a local adapter with no network or HTTP inbox. A server without an injected adapter returns `503` for create and resend. If a delivery call fails after commit, an authorized manager can use the invitation list to find the entry and resend once the cooldown passes.

The web invitation route is `/account/accept-invitation#token=<proof>`. The browser validates the proof shape, removes the fragment from history, holds the proof in memory, and submits it in JSON when the recipient confirms. The page uses a no-referrer policy. A signed-out recipient can sign in on the same page and keep the pending proof. A recipient who needs to verify their email can open the verification flow in a separate tab.

## F03.6 review findings

| Severity and state | Finding and disposition |
| --- | --- |
| High · Fixed | Identity and invitation source throttles counted individual IPv6 addresses. They now share a canonical source bucket for an IPv6 /64 or IPv4 address. |
| High · Fixed | Organization and workspace creation had no shared request ceiling. The API now throttles by source and authenticated actor before starting provisioning. Database authorization remains mandatory for the request itself. |
| Medium · Fixed | The runtime schema check accepted logins with database TEMP privilege. It now rejects those grants on both streams. Privileged routines qualify application relations and pin their search path. Keep explicit EXECUTE grants and schema ownership under review after grants or restore. [PostgreSQL privileged function guidance](https://www.postgresql.org/docs/current/sql-createfunction.html#SQL-CREATEFUNCTION-SECURITY) |
| High · Open for public launch | Password-only sessions remain susceptible to credential theft. MFA, supported recovery and recent authentication are public-launch requirements. |
| Medium · Open for hosted release | Generic registration, login and recovery responses reduce account enumeration. Known and unknown account database paths still do different work, and deliberate account throttling can delay legitimate users. Provider failure and latency are kept out of the recovery response. Validate timing and traffic behavior under realistic hosted load before public enablement. |
| Medium · Operational | Application limits and bounded pool queues constrain individual sources and actors. Public ingress still needs aggregate abuse protection, monitoring and retention for rate limits and audit events. Database operator actions that disable an actor must preserve an active owner for every affected organization. |

The local review covered fresh session issuance, rotation, absolute and idle expiration, revocation, cookie scope, exact-origin CSRF and CORS, scope binding on the control primary, invitation and account-proof consumption, concurrent membership mutations, SQL binding, routine grants, shard context cleanup and application log redaction. Hosted ingress, provider delivery, database role behavior on live fixtures and provider log configuration require separate evidence.

## Durable jobs

Job producers run within a workspace write transaction. The router derives actor, organization, workspace and shard from authenticated server context. The queue routines check the transaction scope and shard fence, and the composite foreign key binds each job to its workspace. Dedicated worker logins can use queue routines and read migration versions. The directory login can discover shard references and request an exact actor, workspace and route authorization decision. Worker logins have no direct access to application or queue tables. A shard worker is a trusted service principal for the jobs on its assigned database, so a worker credential grants access to claimable payloads across workspaces on that shard.

The worker validates the registered type, payload and version. The control-primary check binds the actor and workspace to the active assignment, routing epoch and current endpoint reference before execution, on heartbeat, and before successful settlement. A random lease token, worker ID and database-clock expiry fence renewal and settlement. Renewal checks expiry after acquiring the row and route locks. Cancellation stops renewal and takes precedence over completion. The local shard fence serializes successful settlement with route disablement. Control authorization and shard settlement use separate transactions, so revocation can race with work already in progress. Future handlers with side effects need authorization, fencing and idempotency at their write boundary. Keep job payloads, lease tokens, SQL and credential values out of logs. See [worker operations](BACKGROUND-WORKER.md).

## Transactional outbox

Outbox scope comes from the authorized workspace transaction and the shard route. The event references its workspace through a composite key. Existing business-table FORCE RLS applies when the settings repository writes. The producer can record only the registered schema through a scoped routine. The worker can poll, resolve and prune through fixed-search-path routines owned by the shard migrator. It cannot read outbox or business tables directly, record an event or replay a dead letter. Schema owners retain the separate audited replay capability.

Dispatch checks the current actor's write authorization, the assigned primary reference, shard identity and routing epoch. The shard locks its local route for enqueue and checks the event revision under a row lock. Control authorization and shard writes are separate transactions, so a permission change can race with dispatch. The job worker reauthorizes before executing. No endpoint or route comes from the payload. The settings-removal event payload is empty. [Outbox security and operations](TRANSACTIONAL-OUTBOX.md)

## Webhook ingress

The enabled adapter verifies HMAC-SHA-256 over the method, timestamp and raw bytes, using a constant-time comparison for valid-length signatures and a five-minute clock tolerance. POST accepts uncompressed UTF-8 JSON with a 4 KiB limit. The verifier runs before JSON parsing and shared rate accounting. PostgreSQL minute counters enforce global, provider and source ceilings across API instances; counter failures deny persistence with a sanitized `503`. Local source buckets, concurrency and ingress deadlines bound work before shared accounting. A configured trusted proxy is required to honor its forwarding headers, and IPv6 sources share a /64 bucket. Shared source keys use a domain-separated HMAC; raw addresses are not stored. The synthetic adapter is opt-in and restricted to `NODE_ENV=test`.

Provider account and resource identify one durable binding. Database constraints prevent rebinding the same tuple to another tenant even after revocation. A binding is useful only while its actor retains workspace write access and the organization is not suspended. The API resolves the live binding and scope on the control primary before opening the tenant transaction, then uses the local route and authorization deadline fences. Receipt and outbox inserts commit together. Retained event IDs distinguish identical retries from conflicting bodies. Runtime and worker logins receive narrowly scoped routine access. Reader logins receive no webhook access.

Dispatch checks the live binding, actor, workspace and shard assignment. The job checks them before execution, on heartbeat and before successful settlement. Control and tenant checks use separate transactions, so revocation can race with work already authorized. The synthetic handler has no external side effects. Keep signing secrets, headers, raw bodies, digests and provider event identifiers out of routine logs. [Webhook operations](WEBHOOKS.md)

## F05.4 operational boundaries

The worker store obtains fresh control decisions for dispatch, renewal and successful or retry settlement. Deferred tenant triggers reject queue/outbox/receipt inserts, dispatch, renewal and successful settlement when the two-second decision expires, including local lock waits. This bounds stale authorization but cannot make revocation atomic across databases. Database clocks must remain synchronized. Application and worker credentials remain trusted to supply authorized context; deadline settings do not protect against a compromised service credential. External handlers must check authorization and leases at the mutation boundary, preserve operation identity and reconcile uncertain outcomes. [Detailed mutation contract](F05-OPERATIONS.md#authorization-leases-and-revocation)

Only schema owners can suspend organizations or replay dead letters with an incident ticket. Replay keeps the original operation key and appends an audit record; successful jobs cannot be replayed. Retention preserves active dependencies and incident audit evidence. Bounded shard polling, connection admission and cooldown isolate shard failures while control outages stop authorization. Use the [connection budgets, retention policy and monitoring runbook](F05-OPERATIONS.md) before any separately authorized hosted rollout.

## Provider connection security (F06.1)

- All real providers remain disabled in the registry and cannot activate in SQL. The synthetic adapter requires explicit test configuration and an actual test process. Registration validates and copies each array, including rejection of sparse arrays; callers cannot mutate stored metadata.
- A tenant row is metadata, not proof of external ownership. Only the migration owner can attach the control reservation. Runtime and worker roles cannot write bindings or capabilities. Unique provider/account/resource ownership is serialized by PostgreSQL and cannot be transferred after revocation. Binding, connection, organization, workspace, processing actor and revision must agree before linked work is permitted.
- The connection table uses ENABLE/FORCE RLS and a composite workspace foreign key. Identity and an attached binding are immutable. Updates require an allowed lifecycle transition and exactly one revision increment. The runtime has scoped SELECT/INSERT/UPDATE only; readers and workers have no direct table access. `revoked` and `disconnected` cannot return to active. `expired` and `error` deny capabilities even if the caller retains an old revision.
- Privileged connection routines are owned by non-superuser, non-BYPASSRLS migrators, qualify application relations, pin `search_path=pg_catalog`, revoke PUBLIC execution and grant only the required runtime/worker entry points. The worker fence temporarily sets and restores tenant scope while FORCE RLS remains in force; no tenant-schema USAGE grant is added for workers.
- The application capability check and worker execution decision recheck the database-clock deadline after locks. Ingress, dispatch, renewal and successful settlement also retain deferred commit checks and row/lease fences. An authorization result is valid at its check boundary; it is not a reusable token or permission to perform a later external mutation. Separate control and tenant commits retain the documented two-second revocation window, and a compromised service credential is outside the context-setting protection.
- There is no credential field, token log or OAuth endpoint in F06.1. Application errors expose categories; routine logs omit proofs, connection strings, raw payloads, provider identifiers and SQL parameters. Hosted proxy/database log redaction still requires deployment evidence. No hosted database was used for local acceptance.

## Credential storage security (F06.2)

The tenant-primary store uses FORCE RLS and narrow, migrator-owned routines. Tenant migration 0010 is required for all actor-store operations. Only the existing trusted shard runtime has an application grant to execute the three credential routines. Workers and readers receive no access, and the runtime receives no direct credential-table privileges. The internal application caller must first obtain current workspace write access and trusted control-primary ownership for the active connection. [PostgreSQL row security](https://www.postgresql.org/docs/17/ddl-rowsecurity.html) · [Security-definer routines](https://www.postgresql.org/docs/17/sql-createfunction.html#SQL-CREATEFUNCTION-SECURITY)

Only envelopes, key IDs, revisions and expiry metadata are stored. Stale writes fail compare-and-swap checks. Credentials are authenticated against the scoped connection, current revision and expiry before plaintext can reach the internal consumer. Older envelopes inserted into newer rows fail authentication of the metadata. An independent recovery protocol is required to detect restoration of an older complete state. [F06.1 review](F06.1-REVIEW.md)

F06.2-C reauthorizes the actor, route and control binding before replacing a historical envelope with the active-key envelope. Both revisions, expiry and the authenticated source envelope must match at the tenant write boundary. A lifecycle transition deletes the credential in its fenced tenant transaction. Control-only revocation still has the bounded two-second authorization window. Hosted logging and key authority, recovery reconciliation, refresh, reconnect, provider approval and external side-effect fencing remain open. [F06.2-C lifecycle and retirement](F06.2-HANDOFF.md#f062-c-rotation-and-lifecycle)
