# Decisions

## D-032 · Accept F06.4 locally with live release gates open

- **Date** 2026-12-15
- **Task** F06.4 final maintainer review
- **Reviewed revision** `c061b1a86b256af96f6ed7e56396eda83435c1aa` on `f04/workspace-shell`

Accept the source-matched DEV-01 evidence for the isolated Meta fixture under D-029 through D-031. The pinned audit exit is accepted on maintainer confirmation. Live provider authorization, persistence and activation remain gated by B-012, Meta policy confirmation, applicable app approvals, independent live security review, operational redaction, restore reconciliation and hosted evidence under B-002 and B-003. [Acceptance and release gates](docs/F06.2-HANDOFF.md#f064-final-maintainer-acceptance)

## D-031 · Isolate Meta fixture activation

- **Date** 2026-12-15
- **Task** F06.4-D
- **Baseline** `f8b40055d58addf1e8f47cf131904624f49ccc2f`

The fixture activates one discovered asset per completed OAuth intent for account discovery. It stores the expiring synthetic User grant through the existing credential service on a synthetic connection. The intent ID determines the connection ID, and a separate control-primary reservation binds the chosen platform asset and linked Page to that intent. The fixture verifies the same hold on retries and holds control authorization and ownership locks through the fenced tenant commit. A failed or uncertain commit keeps the reservation available for the original intent. The existing connection lifecycle deletes the credential on revision changes. Live provider activation, worker dispatch and credential use remain gated by the existing registry and webhook ownership proofs. [F06.4-D and F06.4-E handoff](docs/F06.2-HANDOFF.md#f064-d-persistence-and-activation)

## D-030 · Sequence Meta discovery before fixture persistence

- **Date** 2026-12-15
- **Task** F06.4-C through F06.4-E
- **Baseline** `f04/workspace-shell` at `a67d159390b42a1e2ff5d1b2c45ba5e86591ff87`

The maintainer approves fixture-only discovery in F06.4-C, fixture-only encrypted credential persistence and activation in F06.4-D, and security review and full local acceptance in F06.4-E. Discovery uses the existing one-time claim and completion authorization, and returns only validated asset identities and capability evidence. Credential writes, ownership reservations and activation remain deferred to the reviewed persistence design. D-029, B-012, current Meta policy confirmation, app approvals, independent live security review and hosted release gates continue to apply. [Meta handoff](docs/F06.2-HANDOFF.md#f064-meta-integration-handoff)

## D-029 · Allow only an isolated Meta OAuth fixture

- **Date** 2026-12-15
- **Task** F06.4-B
- **Baseline** `f04/workspace-shell` at `7f9a7cda7c8fa8cb16b6e9ff04cccdc23c28df30`

The maintainer approves synthetic issuer and S256 behavior inside isolated test fixtures only. Require S256 and a matching issuer supplied in the callback by the provider fixture. Routing, configuration and locally constructed request parameters cannot supply issuer evidence. Fixture results establish simulated behavior only. Missing, mismatched or invalid security properties fail closed without fallback, downgrade or exceptions in the common OAuth checks.

Keep live Meta authorization, exchange and activation disabled. Production settings cannot enable fixture transport. Keep B-012 open for independent live security review and retain current Meta policy confirmation, app approvals and hosted release gates. This decision grants no approval for an alternative live security profile. [B-012](BLOCKERS.md#b-012--meta-web-oauth-compatibility-decision) · [RFC 9700 review references](docs/F06.2-HANDOFF.md#f064-b-compatibility-decision)

## D-028 · Use Facebook Login for Business with a pinned Graph version

- **Date** 2026-12-15
- **Task** F06.4-A

Select the Facebook User-token configuration and Graph API v26.0 for Facebook Pages and linked Instagram Business and Creator accounts. Require independent request, provider grant and app approval evidence before assessing permission eligibility. Keep the registry disabled and configuration inert. The documented web flow leaves PKCE and callback issuer parameters unverified. Require a provider-specific callback binding and security review before live egress. [Meta contract and approval gates](docs/F06.2-HANDOFF.md#f064-a-meta-provider-contract)

## D-027 · Reauthorize OAuth completion and require fresh authorization after uncertainty

- **Date** 2026-12-15
- **Task** F06.3-D

Commit the one-time claim before dispatch. Revocation can commit in the gap between claim and dispatch, and a request already sent may have issued a grant upstream. Reauthorize on the control primary at completion. A committed claim stays spent even when the outcome is ambiguous. Ignore late grants after the deadline. Require a fresh authorization intent and code after uncertainty. Fence callbacks through pending-intent invalidation after a restore. Live persistence and connection activation require an independently reviewed ownership, revision and reconciliation design. [OAuth acceptance and release gates](docs/F06.2-HANDOFF.md#f063-local-acceptance-and-release-gates)

## D-026 · Exchange authorization codes only after a committed claim

- **Date** 2026-12-14
- **Task** F06.3-C

A single committed control-primary claim gates the code exchange. Pin the destination to reviewed provider configuration and require explicit validated granted scopes. Discard the synthetic grant within the private adapter. Use fresh authorization after a failed or uncertain claim, exchange or completion. [F06.3-D handoff](docs/F06.2-HANDOFF.md#f063-d-handoff)

## D-025 · Bind synthetic OAuth callbacks to one registered URI

- **Task** F06.3-B

Use a fixed HTTPS callback with exact Host, scheme and path validation. Seal the initiating workspace and random state proof with a dedicated derived key bound to the initiating session. Keep the existing control-primary authorization and atomic state transitions. Permit the synthetic adapter only with explicit test configuration and a loopback control database. [F06.3-C handoff](docs/F06.2-HANDOFF.md#f063-c-implementation-handoff)

## D-024 · Keep pending OAuth intents on the control primary

- **Date** 2026-12-14
- **Task** F06.3-A

Commit session-bound intent transitions and redacted audit events together on the control primary. Bind each intent to the initiating actor, workspace write authorization, route epoch and exact provider configuration. Use a five-minute maximum lifetime, a SHA-256 state digest and a dedicated AES-256-GCM key for S256 verifier material. Strip the verifier envelope on claim or cancellation. Use a fresh intent after ambiguous claims, retention expiry or key loss. Keep the intent UUID as the correlation for a new connection. Tenant connection ownership, external resource reservations and credential writes retain their existing authorization boundaries. [F06.3-B handoff](docs/F06.2-HANDOFF.md#f063-b-implementation-handoff)

## D-023 · Keep credential consumption and recovery behind explicit authorization boundaries

- **Date** 2026-12-14
- **Status** Accepted for local F06.2 closure
- **Task** F06.2-D

Keep credential access inside the actor-scoped tenant-primary store and restrict plaintext delivery to the existing trusted synchronous consumer. Treat the two-second cross-database decision interval as a residual revocation window that depends on synchronized clocks. Require a separately reviewed authorization and credential-use design before asynchronous use or provider side effects.

Hosted use requires environment-scoped key custody, verified log redaction, controlled retirement across writable primaries and recovery windows, and reconciliation against an independent authority after restoration. [Local acceptance and release gates](docs/F06.2-HANDOFF.md#local-acceptance-and-release-gates)

## D-022 · Require the lifecycle migration for credential access

- **Date** 2026-12-14
- **Status** Verified in focused review and full local acceptance
- **Task** F06.2-D

Gate all actor credential operations on tenant schema 10. Schema 9 supports encrypted storage but permits lifecycle changes without credential deletion. Keep the existing metadata schema gate during upgrade. [F06.2-D review](F06.1-CHECKPOINT.md#2026-12-14--f062-d-maintainer-security-review)

## D-021 · Preserve the credential revision during key rotation

- **Date** 2026-12-14
- **Status** Accepted for local F06.2-C
- **Task** F06.2-C

Rotate a single actor-authorized credential at a time. Verify the authenticated source and obtain fresh authorization in a second transaction before a compare-and-swap of the envelope. Preserve the credential revision and expiry so the same target can be reconciled after an uncertain commit. Tenant lifecycle transitions remove the credential atomically with epoch advancement. Key activation, inventory and recovery escrow are operational prerequisites. [F06.2-C lifecycle and retirement](docs/F06.2-HANDOFF.md#f062-c-rotation-and-lifecycle)

## D-020 · Keep credential storage behind a tenant-primary actor boundary

- **Date** 2026-12-14
- **Status** Accepted for the local F06.2-B foundation
- **Task** F06.2-B

Keep the credential table separate from connection metadata. The existing tenant runtime receives EXECUTE on two scoped routines and has no direct table access. Workers and readers receive no credential grants. The internal store requires current actor write access and the exact trusted control binding for an active connection, and uses a compare-and-swap credential revision for writes. The encrypted payload authenticates the credential revision, connection revision and expiry alongside the secret, so a prior envelope cannot be substituted under newer row metadata. After the read transaction commits, the store rechecks the monotonic deadline before lending the verified plaintext buffer to the synchronous consumer. No credential is introduced into the package entry point, metadata repository, HTTP handlers or worker jobs. See the [storage and recovery handoff](docs/F06.2-HANDOFF.md).

## D-019 · Bind credential envelopes to the stable tenant connection identity

- **Date** 2026-12-14
- **Status** Accepted for the local F06.2-A foundation
- **Task** F06.2-A

Use a versioned AES-256-GCM envelope with an explicit active key ID and configured historical decryption keys. Authenticate the format, algorithm, key ID, organization, workspace, connection, provider and credential purpose. Organization is the stable tenant identity and the routing reference can change. The internal cipher requires a server-owned context and does not grant access to credentials. F06.2-B must enforce authorization, current credential version and expiry at the use boundary and preserve the F06.1 mutation fences. See the [credential handoff](docs/F06.2-HANDOFF.md).

## D-018 · Enforce the provider decision deadline after lock waits

- **Date** 2026-12-14
- **Status** Accepted
- **Task** F06.1-C

Provider capability authorization keeps the earlier of the workspace route decision and the trusted binding proof. The workspace and linked-worker checks sample the remaining interval on the tenant primary after obtaining the connection row lock. They account for elapsed time conservatively on the process monotonic clock, including transaction completion for the linked-worker decision. A fresh control proof cannot extend an already expired workspace route decision. Deferred mutation commit fences and worker privileges remain as defined in [D-016](#d-016--keep-connection-metadata-on-tenant-primaries-and-resource-ownership-on-the-control-primary). Separate control and tenant commits retain the two-second revocation window and require synchronized database clocks. Authorization must be current at the operation boundary. See [local acceptance evidence](F06.1-CHECKPOINT.md).

## D-017 · Reuse pinned tools and separate focused checks from milestone acceptance

- **Date** 2026-12-14
- **Status** Accepted
- **Task** DEV-01

Keep the pinned Windows toolchain, loopback-only fixtures, verbose logs and verified recovery overlays outside the checkout. Preserve the installed dependency tree during verification. Run targeted checks during implementation and sequential full checks at milestone acceptance, with physical standby and migration integrity evidence. Resume from the latest applicable evidence and retain the original acceptance gates. See the [Windows workflow](docs/LOCAL-DEVELOPMENT.md).

DEV-01.1 uses Node TAP for workflow result validation and scopes UTF-8 decoding to native log capture. A focused name filter requires an actual passing test, since Node can report an unmatched file as a passing wrapper. See [B-010](BLOCKERS.md#b-010--windows-powershell-full-run-test-summary-decoding).

## D-016 · Keep connection metadata on tenant primaries and resource ownership on the control primary

- **Date** 2026-12-12
- **Status** Accepted for the locally verified F06.1-B foundation
- **Task** F06.1-B

The existing immutable webhook binding is the sole reservation for an external provider/account/resource. Owner-managed attachment supplies a connection ID, revision and capability proof; runtime callers cannot mint those proofs. Tenant metadata uses FORCE RLS, immutable identity, revision-checked lifecycle changes and the existing authorization deadline. Capability authorization intersects the enabled registry, implemented adapter and trusted binding grants. Real providers remain disabled; only the explicitly enabled test synthetic adapter can activate.

Ingress and worker dispatch, renewal and settlement check linked tenant state. The narrow worker fence belongs to `tenant_jobs`, with migrator ownership, `search_path=pg_catalog` and explicit runtime/worker EXECUTE grants. Workers receive no tenant-schema or direct table access. Revoked resource reservations remain reserved. Separate control/tenant commits retain D-015's bounded revocation window; this foundation does not enable OAuth, token storage or external effects. See [focused verification](F06.1-CHECKPOINT.md).

Record durable decisions with an ID, date, status, rationale and relevant task or reference. If a decision changes, link the new entry from the one it supersedes.

## D-001 · GitHub is the shared development record

- **Date** 2026-12-04
- **Status** Accepted

Codex and ChatGPT hand off work against a GitHub branch and commit. The six root handoff files distinguish product scope, task state, verification evidence, blockers and durable decisions. Keeping them with the code gives each reviewer a consistent view of the evidence. Use the [repository workflow](AGENTS.md) to prepare and verify a handoff.

## D-002 · Separate application and migration database access

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F02

Application processes use pooled restricted runtime logins. The migration process loads direct migrator credentials from a separate ignored file and verifies the confirmed development endpoint before apply. The control database stores shard endpoint references. This keeps credentials out of the routing directory and confines schema creation to the migrators. See the [migration runbook](docs/DATABASE-MIGRATIONS.md) and [B-001](BLOCKERS.md#b-001--neon-development-migrators-lack-create).

## D-003 · Check workspace permissions on the control primary

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F03

The router's server entry point takes the actor ID supplied by authentication, reads current permissions on the control primary, then binds the authorized workspace to the shard operation. Active organization owners and admins can access that organization's workspaces. Members need an active workspace grant. Viewers can read and editors can read or write. A disabled actor or revoked organization membership denies access, and each new transaction checks again. The control runtime has permission to execute the authorization query. The migrator owns the identity and membership tables.

## D-004 · Store revocable authentication sessions on the control primary

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F03.2

Use Node's supported scrypt implementation with per-password salts and PostgreSQL for session state, rate counters and audit events. The browser holds an opaque session token and the control primary stores its digest. Session renewal and revocation serialize on the actor. Workspace operations resolve the authenticated actor and verify current membership within one control-primary query before invoking the existing tenant router. The restricted runtime uses narrowly granted functions owned by the control migrator. The tenant migration stream retains its existing schema. See the [auth security documentation](docs/SECURITY.md#password-authentication-and-sessions).

## D-005 · Publish tenant reservations after the shard commits

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F03.3

The control primary reserves stable IDs and creates the organization, owner and paused assignment atomically. A separate, idempotent transaction on the assigned shard writes the route or workspace. The control primary makes the reservation ready once the shard commit succeeds and the assignment still matches. The same actor and creation key can recover a failed shard attempt or an interrupted publication. Catalog queries and tenant authorization require ready resources. Workspace switching persists a preference on the session after a normal routed read, and role changes serialize per organization to preserve the last active owner. [Management API and recovery](docs/SECURITY.md#organization-and-workspace-management)

## D-006 · Bind invitation redemption to the verified address on the control primary

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F03.4

Invitation and membership mutations share the organization lock used by existing role changes. A valid session can redeem an invitation only when its credential records the exact invited address as verified and the issuer still has permission. The control primary commits the grant, token consumption and audit event together. A retry by the same verified recipient leaves membership as it stands. Organization removal clears explicit workspace grants to prevent their revival on rejoin. Registration leaves the verification record empty. Delivery is injected as a test-only adapter until a provider and a verification flow are approved. [Security and endpoint details](docs/SECURITY.md#invitations-and-membership-onboarding)

## D-007 · Serialize account-token redemption with authentication changes

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F03.5

Verification uses the current session and an email token tied to the same actor and address. Password recovery uses possession of a purpose-bound email token and preserves the verification state. Both workflows lock the actor on the control primary and recheck the proof before writing. Password reset consumes the proof, invalidates pending verification and revokes all sessions in the transaction that writes the new password and its audit event. Invitation and account emails share an injected delivery interface. The hosted server entry point has no configured adapter. [Email verification and recovery](docs/SECURITY.md#email-verification-and-account-recovery)

## D-008 · Require MFA before public identity launch

- **Date** 2026-12-04
- **Status** Accepted
- **Task** F03.6

The approved F03 backlog covers password authentication, sessions, authorization, email verification and recovery. The security baseline requires MFA at public launch. Keep MFA implementation at that gate and keep current identity use restricted to development. Public identity enablement requires a maintained implementation, recent authentication for factor management, a protected pending challenge, replay-resistant verification, single-use recovery and tested session revocation. [Security baseline](docs/SECURITY.md#mfa-and-public-launch)

## D-009 · Keep active workspace selection on the API session

- **Date** 2026-12-05
- **Status** Accepted
- **Task** F04.1

The browser uses the configured same-site API origin and its HttpOnly session cookie. The organization selector filters the authorized workspace list. The workspace switch action updates the active workspace only after Express authorizes the switch and persists it on the session. A reload reads the API context again. [Architecture](docs/ARCHITECTURE.md#deployment)

## D-010 · Recover onboarding in the browser and keep identity on the API

- **Date** 2026-12-05
- **Status** Accepted
- **Task** F04.2

Keep email proofs in link fragments and remove them after capture. Keep unfinished provisioning keys and normalized names scoped to the actor and organization in browser storage until the client confirms completion. Resume through the existing idempotent create endpoints and persist workspace selection through the authenticated switch. [Account and workspace security](docs/SECURITY.md#email-verification-and-account-recovery)

## D-011 · Use existing control-plane APIs for settings

- **Date** 2026-12-05
- **Status** Accepted
- **Task** F04.3

Settings use the authenticated organization catalog and keep the current organization while navigating between settings sections. The active workspace still comes from the API session. Management tables use actor IDs and roles from the membership API. Invitations issue new workspace grants, and managers can change or remove existing explicit grants. Settings creation keeps its retry record separate from first-time setup, so a settings retry completes the original create independently of onboarding. Invitation links use the account flow's in-memory fragment handling and verified-email redemption. [Management security](docs/SECURITY.md#invitations-and-membership-onboarding)

## D-012 · Keep the durable job queue on each tenant primary

- **Date** 2026-12-05
- **Status** Accepted
- **Task** F05.1

Use migration-owned PostgreSQL routines to enqueue jobs within the authorized workspace transaction and give independent workers narrow execution grants. This keeps the domain write and its job atomic without a cross-database transaction. A worker discovers primaries through the control directory and checks the configured endpoint, shard identity and routing epoch. Database-clock leases with fresh claim tokens fence queue updates and support at-least-once execution. Retained rows enforce workspace-scoped enqueue idempotency. Future handlers own downstream idempotency for their side effects. [Worker operations](docs/BACKGROUND-WORKER.md)

## D-013 · Resolve tenant outbox events and enqueue jobs in one transaction

- **Date** 2026-12-05
- **Status** Accepted
- **Task** F05.2

Store workspace events on the same primary as their business records. Authorize each due snapshot on the control primary. On the shard, lock the current event revision and commit the job insertion and acknowledgement together. A lost commit response is recoverable through the event revision and deterministic job key. Keep direct queue enqueue for operations that already know their target job. The first event carries no business data and has no ordering dependency. Retain successful receipts for 30 days and allow only audited replay of dead letters. [Outbox operations](docs/TRANSACTIONAL-OUTBOX.md)

## D-014 · Route signed webhook events through durable provider bindings

- **Date** 2026-12-06
- **Status** Accepted
- **Task** F05.3

Resolve the signed provider account and resource on the control primary. Reserve that tuple for its original workspace and processing actor after revocation. Store the bounded receipt and matching outbox event in one tenant-primary transaction. Use the receipt ID as the downstream job key and check the binding through dispatch and execution.

Tenant identifiers and destinations come from the directory. Identical retries acknowledge the committed receipt, and conflicting bytes under the same retained event ID receive a conflict. Separate control and tenant transactions leave a revocation race for already authorized work. The only provider in F05.3 is an explicitly enabled test adapter with a handler that has no external side effects. [Webhook operations](docs/WEBHOOKS.md)

## D-015 · Bound distributed admission and authorization without cross-database transactions

- **Date** 2026-12-10
- **Status** Accepted
- **Task** F05.4

Use database-owned minute ceilings on the control primary for verified webhook global, provider and HMAC source buckets. Keep local admission before signature verification and require deployment ingress abuse controls separately. A shared-counter outage denies persistence. Do not introduce another queue or rate-limit service for F05.

Obtain fresh control authorization at dispatch, lease renewal and successful or retry settlement. Carry a two-second database-clock deadline into the tenant transaction and enforce it through deferred triggers after lock waits and during commit processing. Include organization suspension in workspace authorization. This bounds stale decisions; it cannot provide atomic revocation across independent databases or protect against compromised service credentials. Require synchronized database clocks and downstream authorization, lease fencing, idempotency and uncertain-outcome reconciliation before enabling external mutations.

Poll shards with bounded independent lanes and per-shard cooldown. Bound pool admission and cache size, expose sanitized operational records, preserve active retention dependencies, and permit schema-owner dead-letter replay only with a ticket and the original operation identity. Hosted collection, alerts, restore drills and rollout remain separate release requirements. [Operational contract](docs/F05-OPERATIONS.md)
