# Progress

## 2026-12-15 · F06.4 final maintainer acceptance

- Accepted F06.4 locally on `f04/workspace-shell` at `c061b1a86b256af96f6ed7e56396eda83435c1aa`. Independently matched all 28 tested paths in the working tree, acceptance commit and tested `4da5dceb19e98011b084dbaf1bcc88ee80bccbb0` to the saved LF-normalized source fingerprint `9ba70ead9b7da4c2ea3bc3b066b95e6c8fa6fa1930b471c27f7218da13debc1e`. Only handoff documentation differs between the tested and acceptance commits. The pinned toolchain, dependency inputs and local test configuration remain applicable to the reused results.
- Reviewed the saved DEV-01 evidence. Lint, typecheck, production build, unit **49/49**, HTTP **21/21**, PostgreSQL **84/84** and smoke **1/1** passed. All four suites reported zero failures, skips, cancellations and todos. Both saved migration manifests match all **23** normalized SQL hashes (control 13, tenant 10) at the migration baseline and both reviewed revisions. The recovery transcript, WAL streaming record, stop logs and absent PID files confirm physical streaming and clean shutdown of both clusters. The pinned dependency audit passed with exit **0** per maintainer confirmation. The expected raw audit log was unavailable for independent review.
- Confirmed the fixture-only runtime boundaries, disabled Meta registry entries, absent default Meta callback and production denial of fixture setup and activation in source and saved regressions. The original PostgreSQL run stopped at 36 passing TAP entries without a final plan or totals. Client disconnects preceded orderly server shutdown. The initiating event and client exit status are unknown. Residual fixture roles caused the same-root retry to fail with `42710`. A fresh private loopback primary and standby passed the complete suite. [B-013](BLOCKERS.md#b-013--interrupted-f064-e-postgresql-fixture)
- This closure updates `PROGRESS.md`, `F06.1-CHECKPOINT.md`, `TASKS.md`, `BLOCKERS.md`, `DECISIONS.md` and `docs/F06.2-HANDOFF.md`. Verification used repository diffs, hashes and saved evidence. [Local acceptance and release gates](docs/F06.2-HANDOFF.md#f064-final-maintainer-acceptance)
- Next checkpoint is [F06.5 scope confirmation](docs/F06.2-HANDOFF.md#f065-scope-checkpoint). Obtain the authoritative roadmap entry and record its deliverables and acceptance criteria before implementation. The reviewed roadmap does not define F06.5.

## 2026-12-15 · F06.4-E resumed local acceptance

- Verified clean `f04/workspace-shell` at `4da5dceb19e98011b084dbaf1bcc88ee80bccbb0` (tree `601a35e9b3305c4c68758281ef624ed499e589b0`). The 28 LF-normalized file hashes matched the F06.4-E review manifest. The compact sorted map SHA-256 is `9ba70ead9b7da4c2ea3bc3b066b95e6c8fa6fa1930b471c27f7218da13debc1e`. A copy of `reviewed-source.json` is beside the recovery transcript. This handoff changes only `PROGRESS.md`, `BLOCKERS.md` and `TASKS.md`.
- Reused lint, typecheck, unit **49/49** and HTTP integration **21/21** from `U:/marketing-saas-test-env/logs/full-7e6b3d9cfc2343f3bff18e17b3cf9b73`. The maintainer confirmed the pinned dependency audit exit **0**. That directory contains no audit output file. Both DEV-01 migration manifests match all **23** normalized SQL files and SHA-256 `4e62188d156ab94941244cd999ce67dc34a4448c664c4a822e407e96e0bab8da` against `13435061b710abebe7deca56fa0c9b94536649fe`.
- The saved PostgreSQL output stopped after 36 passing TAP entries and had no closing plan or totals. Both servers logged abrupt client disconnects before their orderly shutdowns. The initiating event and original client exit status are unknown. DEV-01.1 requires both a successful process exit and complete TAP. The first retry against the old fixture hit duplicate-role errors. [B-013](BLOCKERS.md#b-013--interrupted-f064-e-postgresql-fixture) records the diagnostics and recovery.
- The fresh private primary and physical standby passed the complete sequential PostgreSQL suite **84/84**, including the updated Meta discovery regression. Production build and smoke **1/1** passed. All **155/155** tests passed across the accepted evidence with zero failures, skips, cancellations or todos. The in-memory DEV-01 invocation reused the pinned tools and four passing stages, and applied the committed TAP validator and security assertions.
- Recovery logs are in `U:/marketing-saas-f064e-recovery-32b74fe3/marketing-saas-test-env/logs/full-9b3f523caa754446a47cc49be3c04bd2`. The parent fixture's `logs` directory contains `standby-stop-f5a2192afc56474498e1c20a376e4e89.log` and `primary-stop-a78e27ab73d5428c95c898ac5d558feb.log`. Both stops exited **0**, both servers logged clean shutdown and both PID files were absent. `U:/marketing-saas-f064e-recovery-32b74fe3/acceptance-transcript.log` records the stage exit codes and primary and standby streaming checks.
- F06.4-E local acceptance passed. Next action is maintainer review of the evidence at the local handoff commit. F06.4 stays open for B-012, operational redaction, current Meta policy confirmation, app approvals, independent live security review, and the B-002 and B-003 hosted gates. Independent restore and split-primary reconciliation remain release risks.

## 2026-12-15 · F06.4-E security review and acceptance preparation

- Reviewed F06.4-A through D on `f04/workspace-shell` at `13435061b710abebe7deca56fa0c9b94536649fe`. Fixed stale authorization evidence in the Meta test fixture and added PostgreSQL callback regressions. The [review checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-e-security-review-and-acceptance-preparation) records the source fingerprint, reviewed boundaries and restore constraints.
- Focused lint, API and worker dependency build and PostgreSQL OAuth **35/35** passed. Reused unit **26/26**, HTTP **6/6**, API typecheck and PostgreSQL migration and lifecycle **22/22**. All **23** migration hashes match. [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql) was resolved for the focused run and the primary stopped cleanly.
- Run [manual full acceptance with the physical standby and pinned dependency audit](docs/F06.2-HANDOFF.md#f064-e-security-and-acceptance-handoff) at the review commit, then review the evidence before closing F06.4. B-012, operational redaction, Meta policy confirmation, app approvals, independent live security review, B-002 and B-003 stay open.

## 2026-12-15 · F06.4-D fixture persistence and activation

- Reviewed the F06.4-C diff at `f8b40055d58addf1e8f47cf131904624f49ccc2f` and confirmed the saved F06.4-B and F06.4-C source fingerprints. F06.4-D rejects duplicate configured grants, changed or expired discovery evidence, unauthorized capabilities and selections outside the original OAuth session and workspace.
- Implemented fixture account-discovery activation in the API fixture, internal database service and fixture harness. The original intent determines the synthetic tenant connection. Control migration 0013 reserves the chosen asset and locks current authorization across tenant commit. The tenant transaction activates the connection and stores its encrypted credential together. The existing disconnect transition deletes its credential.
- Focused lint, API and worker dependency build, API typecheck, **26/26** unit, **6/6** HTTP and **57/57** PostgreSQL tests passed across two focused database runs. DEV-01 verified all **22** historical migration hashes and clean shutdown of the disposable primary. The [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-d-fixture-persistence-and-activation) records the checks, errors, source fingerprint and evidence.
- Next action is [F06.4-E security review and full local acceptance](docs/F06.2-HANDOFF.md#f064-e-security-and-acceptance-handoff). B-012, operational redaction, Meta policy confirmation, app approvals, independent live security review, B-002 and B-003 remain open.

## 2026-12-15 · F06.4-C fixture discovery

- Implemented bounded, in-process Page and linked Instagram discovery in the Meta fixtures. Updated the shared test-only exchange and callback to release validated, token-free asset and capability results after control-primary completion authorization. Added focused PostgreSQL/HTTP coverage for workspace isolation, revocation during discovery, independent permission evidence, malformed and late responses, and replay.
- Reused the reviewed F06.4-B **41/41** evidence and reran the affected paths. Focused lint, dependency build and API typecheck passed. Unit **7/7**, HTTP **6/6** and disposable loopback PostgreSQL **27/27** passed. Preserved all **22** migration hashes. [Checkpoint and fingerprints](F06.1-CHECKPOINT.md#2026-12-15--f064-c-fixture-discovery) · [B-011 recovery](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql)
- Next action is maintainer review of the F06.4-C commit followed by the [F06.4-D persistence design review](docs/F06.2-HANDOFF.md#f064-d-persistence-and-activation). Full local acceptance is due in F06.4-E. B-012, current Meta policies, applicable app approvals, independent live security review and hosted release gates remain open. [B-012](BLOCKERS.md#b-012--meta-web-oauth-compatibility-decision)

## 2026-12-15 · F06.4 scope amendment

- The maintainer approved fixture discovery in C, fixture encrypted persistence and activation in D, and security review and full local acceptance in E. The [decision](DECISIONS.md#d-030--sequence-meta-discovery-before-fixture-persistence) and [handoff](docs/F06.2-HANDOFF.md#f064-meta-integration-handoff) preserve the deferred persistence design and release gates. The existing OAuth claim and completion boundary supports discovery without an architectural or security conflict.

## 2026-12-15 · F06.4-B maintainer review

- Reviewed `da1c2d251966713004981b42628bd67cc00f3f4a` on `f04/workspace-shell` against `7f9a7cda7c8fa8cb16b6e9ff04cccdc23c28df30`. The fixture review passed without code changes. Reused **41/41** passing tests after matching all 14 source hashes and verified all **22** migration hashes. [Review evidence](F06.1-CHECKPOINT.md#2026-12-15--f064-b-maintainer-review)
- At review, the earlier persistence handoff and requested discovery scope required maintainer reconciliation. The subsequent [scope amendment](#2026-12-15--f064-scope-amendment) resolved that gate. B-012, Meta policy confirmation, app approvals, independent live security review and hosted gates remained open. [B-012](BLOCKERS.md#b-012--meta-web-oauth-compatibility-decision)

## 2026-12-15 · F06.4-B restricted Meta OAuth fixture

- Applied [D-029](DECISIONS.md#d-029--allow-only-an-isolated-meta-oauth-fixture) on `f04/workspace-shell` from `7f9a7cda7c8fa8cb16b6e9ff04cccdc23c28df30`. Added the in-process fixture and PostgreSQL/HTTP regressions, reused the common synthetic route and exchange boundaries, and added a fixture configuration denial case.
- Focused lint, service dependency build and API typecheck passed. Unit **12/12**, HTTP integration **6/6** and loopback PostgreSQL **23/23** passed with no failures, skips, cancellations or todos. All **22** migration hashes match. The [checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-b-restricted-meta-oauth-fixture) records files, tested-source fingerprint and DEV-01 evidence. [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql) required the known local process-inspection recovery.
- The next action at this checkpoint was maintainer review of F06.4-B. The subsequent scope amendment schedules persistence design review in F06.4-D and full acceptance in F06.4-E. B-012, current Meta policy confirmation, app approvals, independent live security review and hosted gates remain open. [B-012](BLOCKERS.md#b-012--meta-web-oauth-compatibility-decision) · [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification) · [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness)

## 2026-12-15 · F06.4-B OAuth compatibility review

- Reviewed accepted F06.4-A at `7f9a7cda7c8fa8cb16b6e9ff04cccdc23c28df30` on `f04/workspace-shell`. The documented Meta web flow leaves S256 and callback issuer support unverified. Adapter implementation is paused at [B-012](BLOCKERS.md#b-012--meta-web-oauth-compatibility-decision).
- Verified all 22 migration hashes with the pinned DEV-01 helper and matched the eight paths in the F06.4-A tested-source fingerprint. See the [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-b-compatibility-review) for evidence and pending checks.
- Updated the progress, task, blocker, checkpoint and handoff records. Next action is a documented maintainer decision on the [Meta fixture security contract](docs/F06.2-HANDOFF.md#f064-b-compatibility-decision).

## 2026-12-15 · F06.4-A Meta provider contract and approvals

- Reviewed the F06.3 closure on `f04/workspace-shell` at `77a87b99eb6b56f62218ea29e6d3a2ae74b154fb`. Added disabled Meta registry metadata and permission mapping, inert API configuration and synthetic fixture tests. Official Meta references and release gates are recorded in the [Meta contract](docs/F06.2-HANDOFF.md#f064-a-meta-provider-contract).
- DEV-01.1 focused lint, API and worker dependency build and API typecheck passed. Unit **24/24** and HTTP integration **6/6** passed with zero failures, skips, cancellations or todos. All 22 migration hashes match the baseline. The scope amendment schedules full milestone acceptance in F06.4-E. See the [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f064-a-meta-provider-contract-and-approvals) for the fingerprint, files and evidence.
- Next action is maintainer review of the F06.4-A local commit, then the [F06.4-B fixture-only implementation](docs/F06.2-HANDOFF.md#f064-b-implementation-handoff). App approvals, platform-policy confirmation, live security review and the hosted release gates remain open. [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification) · [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness)

## 2026-12-15 · F06.3 final local acceptance

- Reviewed DEV-01.1 evidence for `f04/workspace-shell` at `75f485daa2997cf561c9c66370aaeeee0a602e8d`. The 14-path source fingerprint matches the security-review checkpoint, and the saved TAP includes the new revision's OAuth regressions. Unit **44/44**, integration **19/19**, PostgreSQL **66/66** and smoke **1/1** passed, for **130/130** with zero failures, skips, cancellations or todos. Lint, typecheck and production build passed. All 22 migration hashes matched baseline `530097f06726ae8f69fc22abada53aa52c11256e`. The physical standby streamed WAL and both servers stopped cleanly. [Acceptance evidence and attribution](F06.1-CHECKPOINT.md#2026-12-15--f063-final-local-acceptance)
- The CI dependency audit (`pnpm audit --audit-level high --fetch-retries=0`) ran with Node **24.23.0** and pnpm **11.7.0**, exited 0 and reported `No known vulnerabilities found`. The saved full run was reused. Closure updates `TASKS.md`, `PROGRESS.md`, `BLOCKERS.md`, `DECISIONS.md`, `F06.1-CHECKPOINT.md` and `docs/F06.2-HANDOFF.md`.
- F06.3 is locally complete. The claim-to-dispatch race and the live persistence and activation review remain relevant for F06.4. Hosted release gates, including [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification) and [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness), remain open. Next action is maintainer review of the local closure commit, then scope [F06.4-A](docs/F06.2-HANDOFF.md#f064-meta-integration-handoff) against the official Meta contract and approval requirements.

## 2026-12-15 · F06.3-D security review and acceptance preparation

- Reviewed `f04/workspace-shell` at `530097f06726ae8f69fc22abada53aa52c11256e` against accepted F06.2. Corrected three stale control migration expectations and added focused OAuth regressions for revocation, late results, restore key rotation and redaction. All 22 normalized migration hashes match. The [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-15--f063-d-security-review-and-acceptance-preparation) records the source fingerprint, review boundaries, focused check results and [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql) recovery.
- F06.3-D remains open for [manual full acceptance with the physical standby and dependency audit](docs/F06.2-HANDOFF.md#f063-d-manual-acceptance). Review that evidence before closing the milestone.

## 2026-12-15 · F06.3-C secure token exchange

- Implemented the private exchange framework on `f04/workspace-shell` from `ca8f0594d54e6651c25e1b068e479aedd08a9d97`. The synthetic callback now uses a test-only transport after the committed control-primary claim. Changes cover the exchange, claim deadline, synthetic adapter, callback, focused tests and handoff records.
- On resumption, all 11 checkout files matched the saved snapshot before handoff edits. The six source and test files matched the saved post-fix run. Reused its passing focused lint, service build, API typecheck, unit **6/6** and PostgreSQL **15/15** with zero failures, skips, cancellations or todos. Recomputed all **22** migration hashes against the baseline. The [checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f063-c-secure-token-exchange) records the fingerprint, fixture shutdown and [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql) recovery.
- F06.3-C met focused local acceptance. Next action is to review the local F06.3-C commit and apply the [F06.3-D handoff](docs/F06.2-HANDOFF.md#f063-d-handoff) before full local acceptance with the physical standby. Hosted release gates remain open.

## 2026-12-14 · F06.3-B synthetic OAuth start and callback

- Implemented the test-only API harness and private-store adapter on `f04/workspace-shell` from `0b3b79c0de4a59797cb7a43f43309839bfe4a272`. Changed API wiring, the DB adapter and package entry point, DEV-01 environment isolation, the focused OAuth fixture and handoff records.
- Focused lint, service build and API typecheck passed. Unit **10/10** and PostgreSQL **14/14** passed without skips, failures or cancellations. All 22 migration hashes match. The [checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f063-b-synthetic-oauth) records the tested source fingerprint, recovered build and [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql) process-inspection failures, and primary shutdown evidence.
- F06.3-B is complete locally. Next action is maintainer review of this commit and the [F06.3-C authorization and reconciliation handoff](docs/F06.2-HANDOFF.md#f063-c-implementation-handoff). Full acceptance and hosted release gates remain open.

## 2026-12-14 · F06.3-A OAuth transaction state

- Implemented the internal control-primary OAuth transaction store and control migration 0012 on `f04/workspace-shell` from `d41ba8075d7447185e819f81062a258c8952844f`. Changed the store, schema gate, migration history unit assertion, synthetic PostgreSQL tests and handoff records.
- Focused lint, service dependency build, DB typecheck, unit **6/6** and PostgreSQL **7/7** passed. All **21** prior migration hashes match. The [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f063-a-oauth-transaction-state) records the exact tested source fingerprint, migration hash and logs. [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql) was worked around with a verified disposable loopback primary.
- F06.3-A is complete locally. Next action is review of the local commit, then the [F06.3-B synthetic start and callback](docs/F06.2-HANDOFF.md#f063-b-implementation-handoff). Full F06.3 acceptance and hosted release gates remain open.

## 2026-12-14 · F06.2 final local acceptance

- Reviewed the saved DEV-01.1 full run for the clean `f04/workspace-shell` checkout at `417a4baa9eecd7be9f8541ee4179425ecdb077bf`. Unit **37/37**, HTTP integration **19/19**, PostgreSQL **49/49** and production smoke **1/1** passed. Total **106/106**, with zero failures, skips, cancellations or todos. Lint, typecheck and production build passed. Verified physical standby streaming and clean shutdown of both disposable servers.
- Recomputed the manifest with pinned Node 24.23.0. All **21** normalized migration hashes match the saved manifest and baseline `896c3f51a24937a97b0017554696da64b3cb843f`. Schema versions are control 11 and tenant 10. Reused the passing CI dependency audit because the audit inputs match F06.1. See the [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f062-final-local-acceptance) for evidence paths and provenance.
- Closure changes cover `TASKS.md`, `PROGRESS.md`, `BLOCKERS.md`, `DECISIONS.md`, `F06.1-CHECKPOINT.md` and `docs/F06.2-HANDOFF.md`. F06.2 is locally complete. [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification), [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness) and the [operational release gates](docs/F06.2-HANDOFF.md#local-acceptance-and-release-gates) remain open. Next action is maintainer review of the local acceptance commit, then review and scope F06.3-A against the [OAuth handoff](docs/F06.2-HANDOFF.md#f063-secure-oauth-framework-handoff).

## 2026-12-14 · F06.2-D migration history unit-test correction

- From `f04/workspace-shell` at `1ec141c81da04969342def3c3f0b6e9fed83dbed`, corrected `tests/unit/database.test.mjs` to expect tenant migration versions 1–10. The test also verified control versions 1–11. Migration SQL and validation code were untouched.
- DEV-01 focused package build and the database unit file passed **6/6**, with zero failures, skips or cancellations. See the [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f062-d-migration-history-unit-test-correction) for the run and next action. F06.2 full acceptance remains open.

## 2026-12-14 · F06.2-D maintainer security review

- Reviewed clean `f04/workspace-shell` baseline `896c3f51a24937a97b0017554696da64b3cb843f` against accepted F06.1. The actor store requires tenant schema 10 for all credential operations so work cannot begin before lifecycle cleanup is installed. See [D-022](DECISIONS.md#d-022--require-the-lifecycle-migration-for-credential-access).
- Focused lint, package compilation, database typecheck and PostgreSQL passed. TAP recorded **3/3**, zero failures, skips or cancellations. All 21 migration hashes match. The disposable primary stopped after [B-011](BLOCKERS.md#b-011--sandbox-process-inspection-for-disposable-postgresql). The [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f062-d-maintainer-security-review) records paths, evidence, residual risks and prerequisites.
- Next action after separate authorization is the checkpoint's DEV-01 `Full` command with the physical standby. F06.2 acceptance and hosted release gates remain open.

## 2026-12-14 · F06.2-C key rotation and credential lifecycle

- Started clean on `f04/workspace-shell` at `483d412dc6464c14d4ff864f8370b5eafb0f4213`. Implemented actor-scoped single-credential rotation, authenticated envelope compare-and-swap, and tenant lifecycle cleanup. The key retirement and recovery prerequisites are in [D-021](DECISIONS.md#d-021--preserve-the-credential-revision-during-key-rotation) and the [handoff](docs/F06.2-HANDOFF.md#f062-c-rotation-and-lifecycle).
- Pinned focused lint, service compilation, database package typecheck, cipher unit **8/8** and PostgreSQL **48/48** passed. The main PostgreSQL suite reran **46/46** on the final restart/resume fixture. Verified narrow grants, rollback, rotation and lifecycle races, expiry, FORCE RLS and physical standby. All 20 baseline migration hashes match. Fresh 11/10, incremental tenant 9→10 and repeat apply passed. See the [compact checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f062-c-credential-rotation-and-lifecycle) for changed paths, the first fixture failure, logs and the new migration hash.
- Next action is maintainer review of the local F06.2-C commit, then separate scoping from the [F06.2-D handoff](docs/F06.2-HANDOFF.md#f062-d-handoff). The existing cross-database revocation window, [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification), [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness), hosted key authority and full F06.2 acceptance remain open.

## 2026-12-14 · F06.2-B credential storage and authorization

- Resumed `f04/workspace-shell` at `22b6fb9357b7cb23987a67189238349bb7481874`. Reviewed the F06.1 ownership and expiry fences before implementing the internal actor-only store. The tenant-primary migration, narrow routine privileges and authenticated revision and expiry are recorded in [D-020](DECISIONS.md#d-020--keep-credential-storage-behind-a-tenant-primary-actor-boundary).
- Finalized the local F06.2-B checkpoint using the saved focused lint, service compilation, database package typecheck and PostgreSQL **43/43** results with zero failures, skips or cancellations. The four changed database modules reproduce the saved JavaScript and all four credential cases appear in the saved TAP report, which contains neither synthetic plaintext marker. Both disposable local servers stopped. See the [checkpoint](F06.1-CHECKPOINT.md#2026-12-14--f062-b-encrypted-credential-storage-verified) for changed paths and logs.
- Fresh 11/9, incremental tenant 8→9 and repeat apply passed. The regenerated 20-file manifest matches the saved manifest and all 19 prior SQL hashes match F06.2-A. Tenant 0009 normalized SHA-256 is `d7c4c00fd1bf560cb42c2cc51b7a1ae7db01cdd585a0d668296b210be7d93b27`.
- Next action is maintainer review of the local F06.2-B revision, then review of key lifecycle, recovery and the credential-use boundary against the [F06.2-C handoff](docs/F06.2-HANDOFF.md#f062-c-handoff). Full F06.2 milestone acceptance and hosted gates [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification) and [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness) remain open.

## 2026-12-14 · F06.2-A credential encryption foundation

- Started on `f04/workspace-shell` at `434e96b526a2b0969be6a9383a40102f8b20116c`. Added the private versioned credential cipher and synthetic tests. The scope, format, key authority boundary and follow-up work are in [D-019](DECISIONS.md#d-019--bind-credential-envelopes-to-the-stable-tenant-connection-identity) and the [F06.2-B handoff](docs/F06.2-HANDOFF.md#f062-b-handoff).
- Focused lint, package compilation, database package typecheck and 12/12 unit tests passed with zero failures or skips. All 19 migration hashes match accepted F06.1. Changed paths and exact logs are in the [checkpoint](F06.1-CHECKPOINT.md). Credential storage and operational key lifecycle remain pending. Next action is review of the checkpoint and the proposed F06.2-B storage and authorization design.

## 2026-12-14 · DEV-01.1 Windows test reporter verification

- Started `f04/workspace-shell` at accepted F06.1-C `fd474815a1f42775b96912e194de8f345692a937`. Updated `scripts/dev.ps1`, added `scripts/dev-test-output.ps1`, made the test commands in `package.json` emit TAP, and added `tests/workflow/dev-test-output.test.ps1`. Updated the local development guide and handoff records. No product source, dependency or migration changes.
- Pinned Windows PowerShell unit verification passed **29/29**, named Focused passed **1/1**, and reporter regressions passed **17/17**. [B-010](BLOCKERS.md#b-010--windows-powershell-full-run-test-summary-decoding) is resolved in the workflow. Full product acceptance was outside this verification. See the [compact checkpoint](F06.1-CHECKPOINT.md) for logs. Next action is maintainer review of the separate local DEV-01.1 commit.

## 2026-12-14 · F06.1-C local milestone acceptance

- Accepted on `f04/workspace-shell` from DEV-01 `550772fe32cfc54d1726c0f6f9a3c56c5eeab428`. Checked all 15 original overlay paths against the existing source snapshot and reused applicable passing work. Final source and dependencies match the verified revision. The only subsequent edits were acceptance records and the F06.2 handoff.
- Full lint, typecheck, production build and CI dependency audit passed. Unit **29/29**, HTTP integration **19/19**, PostgreSQL **40/40** including readiness and physical standby, and production smoke **1/1** passed with zero failures, skips or cancellations. Verified workspace and linked-worker lock-wait expiry, tenant isolation and FORCE RLS, narrow grants, row and mutation commit fences, pool recovery and fresh, upgrade and repeat migrations. All 19 normalized SQL files match DEV-01, including 17 historical migrations verified against F05.4. Both disposable local servers stopped cleanly.
- [Acceptance evidence, changed paths and next action](F06.1-CHECKPOINT.md). [B-009](BLOCKERS.md#b-009--f061-b-interrupted-temporary-verification-tools) and [B-010](BLOCKERS.md#b-010--windows-powershell-full-run-test-summary-decoding) are resolved for local acceptance. Hosted fixtures and reader access [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification), hosted recovery [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness), and the production gates in the [F06.2 handoff](docs/F06.2-HANDOFF.md) remain open. Next action is maintainer review of the local F06.1-C commit with the acceptance evidence.

## 2026-12-14 · F06.1-C focused failure resolution

- Resumed `f04/workspace-shell` at `550772fe32cfc54d1726c0f6f9a3c56c5eeab428` with all 13 unfinished paths preserved. The isolated DEV-01 registry run reproduced the sparse-array failure, and the working-tree provider suite passed 4/4. Focused lint and service compilation passed. All 19 normalized migration hashes match DEV-01.
- Tightened the workspace and linked-worker deadline checks and added a workspace row-lock regression. Updated the lock observer and bounded-pool recovery assertions, and supplied generated SCRAM fixture credentials for the standalone tenant migration test. Final focused PostgreSQL passed 39/39 with zero skips, including the observed lock waits, commit fences, pool recovery, migration and physical standby. Both servers stopped cleanly. See [the compact checkpoint](F06.1-CHECKPOINT.md) for paths, prior failures and logs. F06.1-C stays open for separately authorized milestone acceptance.

## Current checkpoint · DEV-01

- **2026-12-14.** Windows development workflow on `f04/workspace-shell`, starting at `28dcb072a117f35b083079718c570144d099db58`. F06.1-C provider connection review and final acceptance remain open. The 13 existing tracked/untracked review paths matched `C:/Users/kj871/Documents/marketing-saas-f061c-checkpoint-20261212-175140` byte for byte. The final F06.1-B snapshot also passed all 22 recorded hashes.
- **Toolchain and workflow.** The three cached archives matched their registry SHA-512 values and were recovered to `U:/marketing-saas-tools`. Verified Node 24.23.0, pnpm 11.7.0, PostgreSQL 17.12 and all 32 required links across eight manifests. Added `scripts/dev.ps1`, `scripts/dev-tools.mjs`, `docs/LOCAL-DEVELOPMENT.md` and workflow updates to `AGENTS.md`, `PROJECT.md`, `TASKS.md`, `DECISIONS.md`, `BLOCKERS.md` and `PROGRESS.md`.
- **Verification.** Focused script lint, services build and contracts typecheck passed. Unit passed 6/6, HTTP integration passed 4/4 and PostgreSQL readiness passed 1/1 in both runs, with zero failures or skips. Both SCRAM-authenticated loopback instances streamed WAL before and after restart, stopped cleanly, and tolerated repeated startup and shutdown. Hosted sentinel settings were isolated and restored. The fixture password was absent from persisted logs. Full mode rejected stopped databases before running suites and Verify reported missing pins. Logs are under `U:/marketing-saas-test-env/logs` in `focused-7f8e41046f344c7aac3086f38d407555` and `focused-ef5613a720ec4058b4fbdeb7ce7e062b`. Both databases are stopped.
- **Migration integrity.** Control 0011 and tenant 0008 remain current. All 19 normalized SQL hashes verified, including all 17 historical files against `590446d3cd712a17f73a80fe50e0faa8485ad476`. Control 0011 is `657236748b4d6b74c3046f376786880850010581db1be46e615cbad312557058` and tenant 0008 is `be0daada709b82b580fed3773c561c26be75dac48474609e909a62c6ef8f3366`.
- **Recovery and blockers.** Independently verified all 21 overlay hashes in `U:/marketing-saas-backups/snapshot-2026-12-14T05-01-41-575Z-k5h7ra`. The permanent installation resolves [B-009](BLOCKERS.md#b-009--f061-b-interrupted-temporary-verification-tools). Existing hosted blockers and product review failures remain open. The full product regression and production smoke were outside DEV-01 verification.
- **Final script checks.** Recovered all three tools from copies of the persistent archives with npm cache access unavailable and confirmed the executable versions. A named focused unit test passed 1/1. A name pattern matching no tests was rejected despite Node reporting one successful file wrapper. Logs are in `focused-cda421e05c9d4b8f88f36fdf875c9cbc` and `focused-1b3074e5f2564f6e99ad2503622a27ea`.
- **Next product action.** Resume F06.1-C with `& $dev Focused -TestFile tests/unit/providers.test.mjs` using the [Windows workflow](docs/LOCAL-DEVELOPMENT.md). Triage the recorded provider registry failure, then the provider authorization and bounded-pool failures in the prior `review-deadline-regression.log`. Finish the F06.1-C review and pass full acceptance with the physical standby before closing F06.1. See the [product checkpoint](F06.1-CHECKPOINT.md).

## Historical checkpoints

Planning baseline created. No application code, dependencies, database migrations, live credentials, deployments or tests executed yet. Next task: F01. Record date, task, changed files, commands, actual outcomes, blockers and next step after each session.

## 2026-12-03 · F01 workspace foundation

Implemented a pnpm workspace with a Next.js App Router application, an Express API, and a standalone worker skeleton. The responsive page is the F01 foundation shell. Workspace navigation and switching remain in F04. The worker exposes loopback liveness and leaves durable jobs to F05.

The API separates liveness from PostgreSQL readiness, uses a bounded Drizzle and node-postgres pool, and returns generic readiness failures and correlated API errors. Production database configuration requires verified TLS. Environment validation reports field names without values. The web shell uses a per-request CSP nonce. CI uses a disposable PostgreSQL service and pinned GitHub Action revisions.

### Changed files

- Workspace and tooling `.gitignore`, `.node-version`, `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `tsconfig.base.json`, and `eslint.config.mjs`.
- Applications `apps/web/`, `apps/api/`, and `apps/worker/`, including app-specific environment examples.
- Shared packages `packages/config/`, `packages/contracts/`, `packages/db/`, and `packages/ui/`.
- Verification and hosting `tests/`, `.github/workflows/ci.yml`, `apps/web/vercel.json`, and `render.yaml`.
- Documentation and tracking `README.md`, `TASKS.md`, and `PROGRESS.md`.

### Verified locally

Final checks ran with Node.js 24.23.0 and pnpm 11.7.0.

| Command or check | Actual result |
| --- | --- |
| `pnpm install` and `pnpm install --frozen-lockfile` | Passed. The frozen install also passed in a temporary workspace staged with all eight manifests and no existing `node_modules`. |
| `pnpm audit --audit-level high` | Passed. The registry reported no known vulnerabilities. |
| `pnpm lint` | Passed with zero warnings. |
| `pnpm typecheck` | Passed in all seven application and library workspaces. |
| `pnpm test` | Passed 3 unit tests and 4 HTTP integration tests. |
| `pnpm test:postgres` | Passed 1 readiness integration test against disposable local PostgreSQL 17.12. |
| `pnpm build` | Passed for all workspaces, including the optimized Next.js build. |
| `pnpm test:smoke` | Passed 1 production Next.js smoke test covering the shell, per-request CSP and liveness. |
| Filtered hosting builds | Passed the Vercel web build from `apps/web` and the Render API and worker builds from the workspace root. |
| Chrome checks | Passed at widths of 375px and 1280px for layout, overflow and the keyboard skip link. |

The initial verification exposed Windows filter quoting and an Express declaration type inference error. Both were fixed before rerunning the checks. The deprecated ESLint pin was replaced with ESLint 10 and compatible lint plugins.

### Blockers and next task

The workspace has no Git metadata, so `pnpm-lock.yaml` is present but could not be committed. GitHub Actions and the live Vercel, Render and Neon environments remain unverified. No cloud resources were deployed.

Next task is **F02** for the database router, control and shard migrations, tenant context, RLS and two-shard tests.


## 2026-12-03 · F02 PostgreSQL foundation

- F01 baseline verified with pinned Node.js 24.23.0 and pnpm 11.7.0. Frozen install, 3 unit tests, 4 HTTP tests, and the readiness test on disposable PostgreSQL 17.12 passed. The default Node.js 24.16.0 was replaced on PATH for verification. Git reported that this workspace has no repository metadata.
- F02.1 implemented the lazy Drizzle/node-postgres connection factories, validated endpoint references and tuning, direct migration client, timeouts, health probes, and connection shutdown. F02 verification remains pending. Next checkpoint is the control-plane schema.
- F02.2 added the control-plane directory migration, UUID-backed organizations and workspaces, shard lifecycle and endpoint references, and versioned assignments with guarded transitions. The directory's runtime role has read-only access to routing metadata. Next checkpoint is tenant routing.
- F02.3 implemented a server-only tenant context contract, fresh directory resolution and bounded connection leases. Unknown, paused and unavailable tenants fail closed. Assignment versions and shard identity are checked on the data path as part of the following isolation checkpoint.
- F02.4 added explicit write, consistent-read and eventual-read modes. Tenant transactions lease one connection, reject nested router transactions, and never replay a caller's callback. Replica fallback follows an explicit policy.
- F02.5 added workspace-scoped repositories and PostgreSQL RLS, tenant-aware foreign keys, role-separated grants, transaction-local context, and a shard identity and routing-version fence. PostgreSQL verification remains pending. Next checkpoint is the migration runner.
- F02.6 added independent control and tenant migration plans, direct connections, per-stream advisory locks, ordered checksummed history, status and guarded apply commands. The tenant migrator binds the database to its designated shard UUID. Next checkpoint is connection and failure-path verification.
- F02.7 added lazy replica health monitoring, optional PostgreSQL replay-age checks, jittered retries for directory reads, bounded pool admission and sanitized error categories. Replica fallback stops once a transaction callback starts. A disposable local streaming standby is available for verification.
- F02.8 added unit and PostgreSQL integration scenarios and a CI standby step. Local verification is in progress. The first dependency refresh hit restricted npm access while rechecking the lockfile. No PostgreSQL test outcome is recorded yet for F02.
- F02.9 added the root environment template and six database runbooks covering the single-database setup, RLS, Neon and Render configuration, shard moves, migrations and recovery. Neon pooling, role, replica and restore assumptions were checked against official docs. The first local PostgreSQL run passed all seven F02 test entries and the F01 readiness test. Final verification follows after tightening role and FORCE RLS drift checks and adding a shared-database scenario.


### F02 changed files

- Database implementation in `packages/db/src/`, its package manifest, and the control and tenant SQL streams in `packages/db/migrations/`. Reused the pinned Drizzle and node-postgres dependencies. Added a workspace link to the existing config package in `pnpm-lock.yaml`.
- Environment validation in `packages/config/src/index.ts`, optional directory readiness and lifecycle wiring in `apps/api/src/index.ts`, and the root `.env.example`.
- Verification in `tests/unit/database.test.mjs`, `tests/postgres/database.test.mjs`, `.github/workflows/ci.yml` and the root `package.json`.
- Runbooks in `docs/DATABASE-ARCHITECTURE.md`, `docs/DATABASE-SECURITY.md`, `docs/NEON-SETUP.md`, `docs/SHARDING-STRATEGY.md`, `docs/DATABASE-MIGRATIONS.md`, and `docs/DISASTER-RECOVERY.md`. Updated `README.md`, `TASKS.md` and `PROGRESS.md`.

### F02 final local verification

| Command | Actual outcome |
| --- | --- |
| `pnpm install --lockfile-only --no-frozen-lockfile` and `pnpm install --frozen-lockfile` | Passed using pinned Node.js 24.23.0 and pnpm 11.7.0. The frozen install verified the lockfile supply-chain policies. |
| `pnpm lint` | Passed with zero warnings. |
| `pnpm typecheck` | Passed in all seven application and library workspaces. |
| `pnpm test` | Passed 8 unit tests and 4 HTTP integration tests. |
| `pnpm test:postgres` | Passed all 9 entries with zero skips on disposable PostgreSQL 17.12, two distinct shard databases and a physical streaming standby. Also exercised the control and tenant streams sharing the initial database. |
| `pnpm build` and `pnpm test:smoke` | Workspace build passed. The production Next.js smoke test passed. |
| `pnpm db:migrate plan control` and `pnpm db:migrate plan tenant` | Both offline plans passed. PostgreSQL tests also verified status, apply, lock contention, rollback of a failed migration and shard identity. |

The PostgreSQL tests verified FORCE RLS under the restricted runtime login, denial of cross-tenant SELECT, INSERT, UPDATE and DELETE, tenant-aware foreign keys, scoped workspace access and cleared context on the same reused backend. They also verified write fencing, rollback and transaction pinning, no callback replay after a failure, isolation across two shard databases, and primary reads during paused replica replay. Unit tests verified validation and sensitive error redaction.

Dependency recovery required approved access to the public npm registry for pnpm's lockfile policy validation. The first database compile found a Drizzle session type that was too specific to a pool. The adapter now exposes the typed database query interface for the pinned pool client. All applicable final checks passed.

### F02 release checks and next task

F02 is complete locally. Hosted CI, live Neon pooler and compute behavior, Render and Vercel deployment, and a hosted backup restoration drill remain unverified. All migration execution was against disposable loopback PostgreSQL. No cloud resources were provisioned or deployed. The lockfile is updated in the workspace. Git still reports no repository metadata, so no commit could be created.

Next task is **F03**. Read its backlog entry and wire authenticated membership and workspace authorization into the server-side tenant context contract before exposing tenant operations.


## 2026-12-03 · F02 local database environment handoff

Created the ignored local file `apps/api/.env` where the API start and development scripts load it. Used the existing F02 variable names and the requested five-connection pool, 5-second connection timeout, 10-second statement timeout, and primary fallback. Left URL fields and shard routing commented pending local database setup. The migration process takes direct URLs separately.

Validated the file with Node's environment parser and the application's configuration readers. `pnpm lint`, `pnpm typecheck`, `pnpm test` (8 unit and 4 HTTP), `pnpm test:postgres` (9 entries, zero skips on disposable PostgreSQL with a local standby), and `pnpm build` passed. The user will create the database and supply the URLs. F03 remains the next implementation task.

## 2026-12-04 · F02 Neon development checkpoint

Verified the four configured logins on the direct host confirmed for the `marketing-saas` development branch in AWS `us-east-2` and its corresponding pooler. All logins returned the expected `current_database()`, `current_user` and session identity over verified TLS.

| Configuration | Connection | Database | Role |
| --- | --- | --- | --- |
| `DATABASE_URL` | Pooled | `marketing_control` | `control_runtime` |
| `DB_SHARD_1_PRIMARY_URL` | Pooled | `marketing_shard_01` | `shard_runtime` |
| `DB_CONTROL_DIRECT_URL` | Direct | `marketing_control` | `control_migrator` |
| `DB_TENANT_DIRECT_URL` | Direct | `marketing_shard_01` | `shard_migrator` |

Both runtime roles lack database `CREATE`, temporary table creation, public-schema table creation, administrative privileges and role memberships. PostgreSQL rejected both runtime and both migration roles on the opposite database with SQLSTATE `42501` via direct verification. The pooler attempts against the opposite database did not return a PostgreSQL SQLSTATE. The confirmed PostgreSQL `CONNECT` ACLs deny the opposite database. The `shard_reader` catalog checks showed access limited to the tenant database, with neither DDL rights nor administrative privileges. A reader login was verified locally. Neon pooler probes confirmed that the tenant settings disappear after a transaction ends. Both local environment files match the active Git ignore rule and are absent from the index.

### Implementation and changed files

- `packages/db/src/database-roles.ts`, `schema-version.ts`, `router.ts`, `migrations.ts`, `migrate-cli.ts` and `development-shard.ts` validate the restricted Neon mappings, preserve the legacy local roles and version 1 checksums, and add development verification and idempotent shard initialization. The initializer checks both migration grants before applying either stream, stores `DB_SHARD_1_PRIMARY_URL` as an endpoint reference, and activates the shard after both runtime schema checks pass.
- `packages/db/migrations/control/0002_default_privileges.sql` and `packages/db/migrations/tenant/0002_reader_privileges.sql` add default privilege restrictions and read-only shard grants. The version 2 runtime checks enforce the expected tenant table ownership and FORCE RLS.
- `packages/config/src/index.ts`, `.gitignore`, `.env.example` and `.env.migrations.example` separate API and worker runtime credentials from the migration process. The ignored local `apps/api/.env` contains runtime settings. The ignored local `.env.migrations` contains direct migration settings.
- `tests/unit/database.test.mjs`, `tests/unit/env.test.mjs` and `tests/postgres/database.test.mjs` cover endpoint mapping and credential redaction, blocked and repeatable bootstrap, least-privilege grants, reader behavior, and timeout and shutdown behavior with synthetic data. Updated `docs/NEON-SETUP.md`, `docs/DATABASE-MIGRATIONS.md`, `docs/DATABASE-ARCHITECTURE.md`, `docs/DATABASE-SECURITY.md`, `TASKS.md` and this log. Dependencies and the tracked lockfile were unchanged.

### Verification

| Check | Actual result |
| --- | --- |
| `pnpm lint` and `pnpm typecheck` | Passed. |
| `pnpm test` | Passed 10 unit and 4 HTTP integration tests. |
| `pnpm test:postgres` | Passed 11 entries with zero skips on disposable PostgreSQL 17.12, including two shard databases on one local primary and a physical streaming standby. |
| `pnpm db:migrate plan control` and `pnpm db:migrate plan tenant` | Both plans passed. Local integration verified apply, repeated initialization, ledger checks, rollback and shard identity. |
| Neon `verify-development` and both migration status checks | Four identities verified. Both migration versions are pending on each stream. Both migrators lack database-level `CREATE`. |
| `pnpm build` and `pnpm test:smoke` | Passed the workspace build and one production Next.js smoke test. |

The local PostgreSQL suite verified that the runtime roles cannot create schemas, persistent tables or temporary tables, assume the migrator roles, own protected tables or bypass FORCE RLS. It verified missing-context denial, cross-tenant SELECT, INSERT, UPDATE and DELETE isolation, tenant-aware foreign keys, cleanup on pool reuse and the reader's write denial. It also verified primary writes, consistent primary reads, eventual primary fallback, real local standby reads, transaction pinning, statement timeout, graceful pool shutdown, rejection of unknown tenants and a controlled cutover. The first PostgreSQL rerun exposed an incorrect local fixture login and a stale endpoint reference key in the test fixture. A fresh disposable cluster and the corrected fixture passed. The pnpm commands used Node.js 24.23.0 and pnpm 11.7.0 with the installed dependencies after pnpm's automatic dependency refresh requested a module directory purge.

### Blocker and exact next task

The Neon database owner must resolve [B-001](BLOCKERS.md#b-001--neon-development-migrators-lack-create) by granting `CREATE` on `marketing_control` to `control_migrator` and on `marketing_shard_01` to `shard_migrator`. No Neon migrations or writes were performed. Once the grants are in place, rerun `verify-development`, run `initialize-development` twice to verify idempotence, confirm both ledgers are applied, and verify the live protected-table grants, tenant resolution, RLS and reader access with disposable synthetic data. This remains F02.

Neon read-replica testing and testing against independently hosted shard primaries remain unverified. The Neon development branch has one compute and no replica. The local suite verifies two databases on one primary and a real local standby. F03 has not started.

## 2026-12-04 · Shared development workflow

Updated `AGENTS.md`, `PROJECT.md`, `TASKS.md` and `PROGRESS.md`, and added `BLOCKERS.md` and `DECISIONS.md`. Codex and ChatGPT now have repository instructions for handing off a task against a named branch and commit. [D-001](DECISIONS.md#d-001--github-is-the-shared-development-record) records the workflow decision.

Verified the handoff links, required blocker fields, open F02 status, and Git ignore and tracking rules for both local environment files. `pnpm lint`, `pnpm typecheck`, `pnpm test` (10 unit and 4 HTTP integration tests), and `pnpm build` passed. The previous checkpoint remains the source for PostgreSQL and Neon verification.

Next action is F02 after the Neon database owner resolves [B-001](BLOCKERS.md#b-001--neon-development-migrators-lack-create). Resume with the grant verification before applying either migration stream.

## 2026-12-04 · F02 Neon development initialization

Reran `verify-development` against the independently confirmed direct development host and its associated pooler. Both migrators returned `create_schema: true`. Both runtime logins still lack schema, public table, and temporary table creation privileges. All four identities matched over TLS, with no administrative memberships and no cross-database `CONNECT`. Closed [B-001](BLOCKERS.md#b-001--neon-development-migrators-lack-create).

| Check | Actual result |
| --- | --- |
| Database package build | `pnpm --filter @marketing/db... build` passed. |
| Control and tenant plans | Both passed. Reviewed the four SQL files and confirmed all checksums matched the previous plans. The plans create schemas and objects, configure RLS, and restrict or grant access. |
| Guarded initializer | Applied two migrations to each database on the Neon `development` branch. The first shard became active with ID `9bad9ba0-c6cb-49c4-b451-aa85ad1e132b`, primary reference `DB_SHARD_1_PRIMARY_URL`, and no replica reference. A second run returned the same ID, reference, and lifecycle. A catalog check found one matching registry row and the same tenant shard identity. |
| Migration ledgers and post-apply preflight | Both ledgers report versions 1 and 2 applied with matching checksums. All four connections report their stream initialized and still pass the role and privilege checks. |
| Live PostgreSQL smoke checks | The migration logins own their stream schemas and tables. Both protected tenant tables enforce FORCE RLS. The control runtime passed readiness and the router rejected an unknown tenant. Pooled shard runtime inserts without context and with mismatched context both returned SQLSTATE `42501` in rollback-only probes. Catalog checks confirmed reader SELECT and route-check access and denied table writes. |

Updated `BLOCKERS.md`, `TASKS.md`, and this log. The earlier lint, typecheck, unit, HTTP integration, and local PostgreSQL results apply to the existing implementation. This checkpoint added the live deployment and smoke evidence. Database changes were limited to the confirmed development branch. The probes left no tenant fixture data.

Next F02 action is to verify a known tenant's route and cross-tenant row isolation using disposable fixtures on a development database with an approved fixture lifecycle, then verify write denial through a live `shard_reader` login. Hosted replica behavior and independent hosted shard primaries remain unverified because no such resources are configured.

## 2026-12-04 · F03 entry check

`verify-development` passed against the existing Neon development configuration. All four expected database and role mappings authenticated over TLS, both streams reported initialized, and both migrators retained `CREATE` on their own database. Both runtime roles still lack schema, public table, and temporary table creation privileges. The probe confirmed cross-database `CONNECT` remained denied and performed no database writes. F03 can proceed while the outstanding F02 hosted checks remain open.

## 2026-12-04 · F03 workspace authorization milestone

Added control migration `0003_workspace_authorization.sql` for actors, organization memberships, workspace grants, and a restricted permission check. The server-only router entry point checks the authenticated actor's current permissions on the control primary before creating a tenant context. Organization owners and admins have access within their organization. Members need a workspace grant, with reads for viewers and reads and writes for editors. The runtime can execute the permission check without direct access to the membership tables. F02 routing still accepts control schema version 2. The new authorization path requires version 3.

Updated `packages/db/src/directory.ts`, `index.ts`, `router.ts`, `schema-version.ts`, and `tenant-context.ts`, the unit and PostgreSQL database tests, the migration runbook, `DECISIONS.md`, `TASKS.md`, and this log. The migration was exercised on disposable loopback PostgreSQL only. The Neon entry check was read-only.

| Check | Actual result |
| --- | --- |
| `pnpm lint` and `pnpm typecheck` | Passed. |
| `pnpm test` | Passed 10 unit and 4 HTTP integration tests. |
| `pnpm test:postgres` | Passed 12 entries with zero skips on the disposable local primary and streaming standby. The new scenario verified viewer write denial, editor writes, cross-organization and sibling-workspace isolation, disabled actors, permission revocation and restoration, and the version 2 authorization gate. |
| Control and tenant offline migration plans | Passed. Version 3 was added to control. The four existing migration checksums matched the prior checkpoint. |
| `pnpm build` and `pnpm test:smoke` | Passed the workspace build and one Next.js smoke test. |

Next F03 milestone is to connect a maintained authentication library and revocable sessions to the server-side actor identity. F03 remains open for authentication, organization and workspace management, invitations, audit logging, and account recovery. F02's outstanding hosted checks remain tracked in `TASKS.md`.

## 2026-12-04 · F03.2 secure authentication and revocable sessions

Reviewed baseline `c6c5fc9` on `main`. Added control migration `0004_authentication.sql` and a control-primary auth store in `packages/db`. The API adds registration, login, session lookup and rotation, logout and logout-all under `/v1/auth`. The authentication code uses salted scrypt hashes, digest-only session storage, Secure HttpOnly cookies, exact-origin CSRF checks and shared PostgreSQL rate limits. Lifecycle audit events use server request IDs. Session-based workspace transactions resolve the actor and check current permissions in one control-primary query before the existing shard and RLS checks. See [D-004](DECISIONS.md#d-004--store-revocable-authentication-sessions-on-the-control-primary).

Changed `apps/api/`, the API config and error contracts in `packages/config/` and `packages/contracts/`, the control migration, auth store and router in `packages/db/`, and the unit, HTTP and PostgreSQL suites in `tests/`. Updated the API environment template, security and migration docs, `TASKS.md`, `DECISIONS.md` and this log. The dependency pins and tenant migration files retain their existing versions.

| Check | Actual result |
| --- | --- |
| `pnpm lint` and `pnpm typecheck` | Passed with Node.js 24.23.0 and pnpm 11.7.0. |
| `pnpm test` | Passed 14 unit and 7 HTTP integration tests. |
| `pnpm test:postgres` | Passed 13 entries with zero skips on disposable loopback PostgreSQL 17.12 with two shard databases and a physical streaming standby. Auth coverage included invalid credentials, duplicate registration, expiration, fixation, replay after rotation, concurrent rotation, logout and logout-all across API instances, rate limits, audit records, and denied cross-tenant access and privilege escalation. |
| `pnpm build` and `pnpm test:smoke` | Workspace build and production Next.js smoke passed. A separate smoke against the built API passed readiness, registration, login, session lookup, logout and replay rejection on disposable PostgreSQL. |
| Control and tenant offline migration plans | Passed. Control version 4 was added. Versions 1–3 on control and versions 1–2 on tenant retain their checksums. Local tests verified migration apply, repeat apply, the ledger and the auth schema gate. |

The first PostgreSQL run caught a raw timestamp conversion error when issuing the cookie. Returning epoch milliseconds from the auth queries resolved it. Migration writes were limited to the disposable loopback cluster. Hosted F02 checks remain open as recorded in `TASKS.md`.

Next action is to review the local F03.2 commit on `main`, then resume F03 with organization and workspace management. Hosted auth enablement, email verification, MFA and account recovery remain open.

## 2026-12-04 · F03.3 organization and workspace management

Reviewed `628765a` on `main`. Added organization and workspace creation, listing, retrieval and renaming, session-scoped workspace switching, and owner-only role changes and membership revocation. Control version 5 reserves the organization, owner, paused route and audit event atomically. Tenant version 3 applies the reserved scope idempotently on the assigned primary. The control primary publishes the resource after the shard commit and keeps pending and failed reservations hidden. Retries use the original actor and idempotency key. Shard selection uses active directory entries and checks the target primary's identity and schema. [D-005](DECISIONS.md#d-005--publish-tenant-reservations-after-the-shard-commits)

Changed the management routes, input validation, shared HTTP security middleware and application wiring in `apps/api/src/`. Updated database management, routing and version gates in `packages/db/src/` and error codes in `packages/contracts/src/index.ts`. Added `0005_tenant_management.sql` and `0003_tenant_provisioning.sql`. Updated the unit, HTTP and PostgreSQL suites, the migration and security documentation, and the task and decision records. Dependencies and the lockfile retain their existing versions.

| Check | Actual result |
| --- | --- |
| `pnpm lint` and `pnpm typecheck` | Passed with Node.js 24.23.0 and pnpm 11.7.0. |
| `pnpm test` | Passed 17 unit and 9 HTTP integration tests. |
| `pnpm test:postgres` | Passed all 14 entries with zero skips on disposable loopback PostgreSQL 17.12 with separate control and two shard databases and a physical streaming standby. Verified concurrent duplicate creates across API processes, wrong-shard and draining-shard rejection, atomic reservation rollback, shard write failure, a shard commit followed by a control publication failure, safe replay, membership revocation, cross-tenant and sibling-workspace isolation, RLS, last-owner protection and audit records. The built API process passed readiness and served tenant operations against these fixtures. |
| `pnpm db:migrate plan control` and `pnpm db:migrate plan tenant` | Passed offline. Existing control versions 1–4 and tenant versions 1–2 match the checksums at `628765a`. The PostgreSQL suite verified local apply and repeat apply. |
| `pnpm build` and `pnpm test:smoke` | Workspace build and production Next.js smoke passed. |

Verification caught UTF-8 BOMs in the new SQL files, outdated migration version assertions and a test using the wrong settings method. These were corrected before the passing run. All migration writes were confined to the disposable loopback cluster. Hosted F02 checks remain open as recorded in `TASKS.md`. There are no open F03.3 local verification blockers.

Next action on `main` is to review the F03.3 local commit, then start **F03.4 invitations and membership onboarding**. Design scoped, expiring invitations and atomic single-use redemption on the control primary, with role limits and audit coverage.

## 2026-12-04 · F03.3 release verification

Reviewed the implementation already committed on `main` at `47fb76b70996d3bdbedf56e96e204a1ff0b93ded` against `628765a`. The checkout and index were clean at the start. Reviewed session and CSRF checks, role and workspace authorization, SQL routine grants, shard routing and RLS, and idempotent reservation and publication. The review found no release-blocking issues. This checkpoint updates `TASKS.md` and `PROGRESS.md`.

| Check | Actual result |
| --- | --- |
| Build, lint and typecheck | `pnpm build`, `pnpm lint` and `pnpm typecheck` passed with Node.js 24.23.0 and pnpm 11.7.0. An initial build on the host's Node.js 24.16.0 passed with an engine warning. The rerun used the pinned version. |
| Unit and HTTP integration | `pnpm test` passed 17 unit and 9 HTTP integration tests with zero skips. |
| Offline migration plans | The built migration CLI passed for control versions 1–5 and tenant versions 1–3. The four prior control checksums and two prior tenant checksums match `628765a`. |
| API and web smoke | The built API returned 200 for liveness and 503 for readiness with database configuration absent. Reused the recorded successful built API readiness and tenant operations with PostgreSQL fixtures from the implementation checkpoint. `pnpm test:smoke` passed the production Next.js check. |
| PostgreSQL | Reused the implementation checkpoint's 14 passing entries with zero skips, including migration apply and repeat apply. Both temporary PostgreSQL logs record clean shutdowns. Neither cluster has a `postmaster.pid` file and no `postgres` or `pg_ctl` process was running. |
| Repository hygiene | Reviewed the implementation paths and scanned added lines for credential patterns. The local environment files are ignored and the index was empty before staging the handoff. |

Local verification is complete. No database connection or migration write was made during this checkpoint. The next action is **F03.4 invitations and membership onboarding**, starting with scoped, expiring invitations and atomic single-use redemption on the control primary.

## 2026-12-04 · F03.4 invitations and membership onboarding

Started from `bbbc5b0` on `main`. Added scoped invitation issuance, listing, expiry, controlled resend, revocation and atomic redemption on the control primary. Added organization and workspace membership listings and workspace grant changes and removal. Existing organization role changes and the last-owner guard share the organization lock with the new operations. Organization removal also clears workspace grants. Acceptance requires the signed-in credential's verified address to match the invitation, so regular accounts remain gated until trusted verification is implemented. Delivery tests use an in-process adapter. [D-006](DECISIONS.md#d-006--bind-invitation-redemption-to-the-verified-address-on-the-control-primary)

Changed the API routes and token helpers in `apps/api/src/`, control-primary onboarding queries in `packages/db/src/`, and control migration `0006_invitations.sql`. Updated the unit, HTTP and PostgreSQL suites, the security and migration documentation, and the task and decision records.

| Check | Actual result |
| --- | --- |
| Lint and typecheck | `pnpm lint` and `pnpm typecheck` passed on Node.js 24.23.0 and pnpm 11.7.0. |
| Unit and HTTP | `pnpm test` passed 19 unit and 10 HTTP integration tests, with zero skips. |
| PostgreSQL | `pnpm test:postgres` passed 15 entries with zero skips on disposable loopback PostgreSQL 17.12 with two shard databases and a physical streaming standby. Verified registration stays unverified, matching verified fixtures can onboard, expired and rotated tokens fail, concurrent redemption creates one audit event, an audit failure rolls back redemption and grants, recipient limits apply, cross-tenant access is denied, revocation is immediate on subsequent requests, and concurrent owner removals preserve one active owner. |
| Migration plans | The built migration CLI passed offline for control versions 1–6 and tenant versions 1–3. Version 6 is the only new migration. PostgreSQL verified local apply and repeat apply. |
| Build and smoke | `pnpm build` and `pnpm test:smoke` passed. The PostgreSQL suite also passed built API readiness and tenant operations. |

An initial TypeScript check caught widened invitation role types. The validated parser now preserves the literal role types. Windows `pg_ctl start` reported `could not create restricted token: error code 87`. Directly launching the bundled PostgreSQL executable started the disposable servers, and both stopped cleanly after testing. The migration ran exclusively on disposable local PostgreSQL.

Next action is to review the local F03.4 commit. Trusted email verification and a delivery provider remain release prerequisites. F03.5 is pending.

## 2026-12-04 · F03.5 email verification and account recovery

Verified that F03.4 was complete on clean local `main` at `1b8a5712d18099496e6df72b369ba09d8cc95b29`, then started F03.5. Added authenticated verification requests and redemption, controlled resend, generic forgot-password responses, and password reset. Verification uses the existing credential's email binding that invitation acceptance already enforces. Reset writes the new password, consumes the proof, revokes sessions and invalidates any pending verification token in the same control-primary transaction as the audit event. [D-007](DECISIONS.md#d-007--serialize-account-token-redemption-with-authentication-changes)

Changed the API authentication and delivery code in `apps/api/src/`, the control auth store and schema version in `packages/db/src/`, and added `0007_auth_account_actions.sql`. Updated unit, HTTP and PostgreSQL tests, the security and migration docs, and the handoff records. Invitation and account emails now use one provider-neutral interface, with an in-process test adapter.

| Check | Actual result |
| --- | --- |
| Lint and typecheck | `pnpm lint` and `pnpm typecheck` passed with Node.js 24.23.0 and pnpm 11.7.0. |
| Unit and HTTP | `pnpm test` passed 20 unit and 11 HTTP integration tests with zero skips. |
| PostgreSQL | `pnpm test:postgres` passed 16 entries with zero skips on disposable loopback PostgreSQL 17.12 with two shard databases and a physical streaming standby. Tests covered expiry, resend rotation, email and purpose mismatch, concurrent redemption, verified invitation onboarding, expired and replayed reset proofs, transaction rollback if the audit write fails, and session revocation across instances. |
| Migration plans | The built migration CLI passed offline for control versions 1–7 and tenant versions 1–3. Control version 7 is the only new migration, and both streams' prior checksums match F03.4. The real PostgreSQL suite verified apply and repeat apply. |
| Build and smoke | `pnpm build` and `pnpm test:smoke` passed. The PostgreSQL suite also passed built API readiness and tenant operations. |

The new migration ran only on disposable loopback PostgreSQL. Both PostgreSQL servers shut down cleanly. Hosted email delivery still requires a configured provider. There are no open local F03.5 verification blockers.

Next action is to review the local F03.5 commit. F03.6 is the next milestone and is pending.

## 2026-12-04 · F03.6 final identity security review

Reviewed clean local `main` at `98d8e9770901e8d8f0c276ebc055327cfb620f05`. Updated API browser security, auth, invitation and tenant management routes to share normalized source buckets and throttle organization and workspace creation by source and authenticated actor. The database runtime schema check now rejects TEMP privileges. Added focused HTTP and PostgreSQL regressions, an incremental F02-to-F03 migration test, and the [severity findings](docs/SECURITY.md#f036-review-findings). Updated the security and migration runbooks and the task, blocker and decision records. [D-008](DECISIONS.md#d-008--require-mfa-before-public-identity-launch) keeps MFA as a public-launch requirement.

| Check | Actual result |
| --- | --- |
| Lint and typecheck | `pnpm lint` and `pnpm typecheck` passed on Node.js 24.23.0 and pnpm 11.7.0. |
| Unit and HTTP integration | `pnpm test` passed 20 unit and 13 HTTP tests with zero skips. New HTTP cases verified stable network buckets and provisioning throttle keys across an actor's sessions. |
| Real PostgreSQL | `pnpm test:postgres` passed 17 entries with zero skips on disposable PostgreSQL 17.12 over loopback, with a streaming standby. Cases covered clean initialization, incremental F02 ledgers, repeat apply, migration failure, cross-database and DDL denial, a TEMP grant failing runtime readiness, FORCE RLS, control-primary permissions and context cleanup. |
| Build and smoke | `pnpm build` passed for all workspaces. `pnpm test:smoke` passed the production Next.js check. The PostgreSQL suite passed the built API's readiness and tenant operations against the disposable fixtures. |
| Migration plans and integrity | Both offline plans passed for control 1–7 and tenant 1–3. All ten SHA-256 checksums match the starting commit under the runner's newline normalization. |
| Dependency audit | The sandboxed registry request initially returned `fetch failed`. The approved registry retry with `pnpm audit --audit-level high --fetch-retries=0` returned `No known vulnerabilities found`. The Node.js project has announced a December 9 security release for the Node.js 24 line. Recheck the runtime before public launch. [Node.js security announcement](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) |

The Windows PostgreSQL initialization reported a restricted-token error during its re-execution attempt. The bundled PostgreSQL executable started the disposable cluster successfully, and a physical copy of the stopped primary streamed WAL as a standby. Both servers shut down cleanly after verification. All database writes in this review were confined to these local fixtures.

Next action is maintainer review of this local checkpoint and separate authorization for the [Neon development upgrade and verification](docs/NEON-F03-MIGRATION.md). [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification) remains open. F03 remains open for hosted email and broader audit logging. F04 is pending.

## 2026-12-05 · F04.1 workspace shell

Started on clean local `f04/workspace-shell` at F03.6 commit `7385c15`. After `git fetch origin`, the remote advertised `main` only. Commit `69851a4` and the original patch were unavailable, so the shell was implemented from F03.6.

Changed `apps/web/.env.example`, the web layout, page, stylesheet, workspace components, browser API client and CSP proxy. Updated the shared shell in `packages/ui/src/index.tsx` and origin validation in `packages/config/src/index.ts`. The UI uses existing endpoints to sign in, sign out, list authorized organizations and workspaces, and restore the active selection. The API authorizes the switch and saves the selection on the session. Updated architecture, decisions, task status, and the unit and smoke checks. [D-009](DECISIONS.md#d-009--keep-active-workspace-selection-on-the-api-session)

| Check | Actual result |
| --- | --- |
| Lint, typecheck and build | `pnpm lint`, `pnpm typecheck` and `pnpm build` passed with Node.js 24.23.0 and pnpm 11.7.0. The production web build was rerun after normalizing the stylesheet encoding. |
| Unit and HTTP integration | `pnpm test` passed 21 unit tests and 13 HTTP integration tests with zero skips. |
| Production web smoke | `pnpm test:smoke` passed. Verified shell markup, a fresh CSP nonce, the configured API origin, no-store, and web liveness. |
| PostgreSQL | `pnpm test:postgres` passed 17 entries with zero skips on disposable PostgreSQL 17.12 over loopback, including routing to a physical streaming standby, tenant authorization, and provisioning recovery. |
| Browser | Headless Chrome with production Next.js, the existing Express API, and a disposable control database and shard passed the keyboard skip link, generic sign-in error, sign-in, empty account, cross-organization workspace switching, network-failure retry, persistent selection after reload, 360px layout, sign-out, and API confirmation of session revocation. Checked the HttpOnly Secure cookie and empty browser storage. |

No local F04.1 verification blockers remain. All database verification used disposable local PostgreSQL. F04.2 is the next action. Start with registration, email verification and password recovery using the local email adapter, then add permission-aware creation from the signed-in empty state and test same-key provisioning retries.

## 2026-12-05 · F04.2 account and organization onboarding

Started from clean local `f04/workspace-shell` at the verified F04.1 commit `5ea4c02bb3d2ed618aadcfb61a0babf3540613ad`. Added web account routes, shared form controls and validation, the workspace setup flow, and an actor-scoped provisioning record in `apps/web/app/`. Updated the workspace API client, shell, styles, route security proxy and production smoke test. Recorded the account link and retry contracts in [Security](docs/SECURITY.md#email-verification-and-account-recovery) and [D-010](DECISIONS.md#d-010--recover-onboarding-in-the-browser-and-keep-identity-on-the-api).

| Check | Actual result |
| --- | --- |
| Lint, types and build | `pnpm lint`, `pnpm typecheck`, and `pnpm build` passed with Node.js 24.23.0 and pnpm 11.7.0. |
| Unit and HTTP integration | `pnpm test` passed 21 unit tests and 13 HTTP integration tests with zero skips. |
| PostgreSQL | `pnpm test:postgres` passed 17 entries with zero skips on disposable loopback PostgreSQL 17.12, including a physical streaming standby. It covered authorization, RLS, provisioning recovery, single-use account proofs, and session revocation. |
| Production web smoke | `pnpm test:smoke` passed the shell and four account routes, including account no-store, no-referrer and CSP headers. |
| Chrome account flows | Production Next.js and the real local Express API passed registration, inline validation, keyboard navigation, password visibility, generic sign-in and recovery feedback, verification and resend, invalid/expired/reused proofs, password reset, revoked sessions, and sign-in with the new password. Used the existing in-process test email adapter. The first DevTools attach timed out. Retrying the harness let Chrome expose and verify a fix for same-tab fragment navigation. |
| Chrome workspace flows | Passed welcome, organization and first-workspace creation, duplicate submit prevention, same-key retry after reload, and automatic selection restored after reload. The harness substituted error responses after real create and switch commits. The API still showed one organization and one workspace. An unrelated actor received denial, and an organization member saw the restricted empty state with no create action. |
| Chrome layout and session | No horizontal overflow at 360, 768, and 1440 CSS pixels across the tested account pages. Verified a revoked-session sign-in prompt, the HttpOnly Secure cookie, fragment removal, and empty browser storage after successful provisioning. |

F04.2 is complete locally. The hosted [fixture and reader verification](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification), [Neon recovery readiness](BLOCKERS.md#b-003--hosted-neon-recovery-readiness), and hosted email delivery remain independent release work. Verification used loopback services and synthetic test data. Both PostgreSQL servers shut down cleanly.

Next action is maintainer review of the local F04.2 commit. Define the scope of F04.3 after that review.

## 2026-12-05 · F04.3 organization, workspace and account settings

Started on clean local branch `f04/workspace-shell` at `baa13ce0966df335b762fd9592d50fdebfed2814`. The backlog described F04 broadly and did not define a separate F04.3. This checkpoint records the management work supported by the existing F03 APIs.

Added the settings routes and components in `apps/web/app/settings/`. Updated the workspace shell, browser API client, provisioning retry records, account flow, styles and Next.js proxy. Extended the production smoke test and updated the task, security and decision records. [D-011](DECISIONS.md#d-011--use-existing-control-plane-apis-for-settings)

Owners and admins can create and rename workspaces, rename organizations, and manage invitations and workspace grants within their authorized scopes. Owners can change or remove organization memberships. Users can create organizations, view accessible workspaces, switch the active workspace and sign out from every device. Member tables show actor IDs and roles. New workspace grants go through invitations. The current API has no profile fields or edit endpoint, verification status or session inventory. Account settings links to the existing verification and password recovery flows.

Reviewed F04.2 fragment token handling, cookie expiration and revocation, exact-origin CSRF, actor-scoped provisioning retries, duplicate submissions, tenant isolation and keyboard and responsive behavior. Workspace actions now refresh the authorized catalog after an access denial. The new invitation route clears proofs from the URL, keeps them in memory and uses the existing verified-recipient rule. Mutating requests include the CSRF header. Last-owner protection, session cookies, invitation limits, database roles and FORCE RLS continue to be enforced by the existing API and database.

| Check | Actual result |
| --- | --- |
| Lint, typecheck, build and smoke | `pnpm lint`, `pnpm typecheck`, `pnpm build` and `pnpm test:smoke` passed on Node.js 24.23.0 and pnpm 11.7.0. The smoke checked the production shell, settings and account routes and the security headers. |
| Unit and HTTP integration | `pnpm test` passed 21 unit and 13 HTTP integration tests, with zero skips. |
| PostgreSQL | `pnpm test:postgres` passed 17 entries with zero skips on disposable loopback PostgreSQL 17.12 with a physical streaming standby. This covered migrations, FORCE RLS, tenant isolation, role checks, last-owner protection, revocation and atomic invitation redemption. |
| Chrome management flows | Production Next.js, local Express and the in-process email adapter passed organization selection, creation and renaming, organization role changes and removal, workspace creation and renaming, same-key recovery with a deliberately lost response, and workspace switching after reload. Owner, administrator and restricted-member controls, forbidden role changes, workspace grant changes and removal, last-owner protection and cross-tenant denial were verified. |
| Chrome invitations and account | Verified invitation issue, resend, revoke, signed-out acceptance, invalidation of rotated or expired proofs and denial for a different recipient. The same recipient could safely retry without restoring a revoked grant. Verified confirmation dialogs, keyboard focus, no page overflow at 360, 768, 1024 and 1440 CSS pixels, sign-out across two sessions and expired-session feedback. An initial browser run used a case-sensitive check for a styled status label. The corrected check verified the actual active state. |
| F04.2 Chrome regression | Passed registration, verification and resend, password recovery, duplicate prevention, same-key retries, selection persistence, isolation, restricted onboarding and revoked-session handling. |

Verification used synthetic data and loopback services. Both disposable PostgreSQL servers shut down cleanly. Hosted email delivery and existing hosted release work remain open. Next action is maintainer review of the local F04.3 commit. F05 durable jobs and outbox is the next backlog milestone.

## 2026-12-05 · F05.1 durable job queue and background worker foundation

Resumed the interrupted working tree on `f04/workspace-shell` at `fcd05cc7f42221bca7096ab7858f0130e327cde7`, the locally recorded origin tip. The staged diff was empty. The checkout contained 21 modified and nine untracked paths before this checkpoint's edits.

Completed the workspace-scoped queue in `packages/db` and the validated job registry in `packages/contracts`. Control migration 0008 and tenant migration 0004 add restricted worker routines and the shard-local queue with state constraints, a composite workspace key, idempotency uniqueness, and indexes for due jobs, expired leases and retention. The standalone worker in `apps/worker` polls trusted primaries, checks authorization before execution, on heartbeat and before success, and handles cancellation, retries, lease loss and bounded shutdown. Renewal verifies expiry after locking. The worker has a side-effect-free probe handler. Updated the app environment examples, `pnpm-lock.yaml`, tests, worker operations, migration, architecture and security documentation, and [D-012](DECISIONS.md#d-012--keep-the-durable-job-queue-on-each-tenant-primary).

| Check | Actual result |
| --- | --- |
| Frozen lockfile install | pnpm 11.7.0 verified 314 lockfile entries and reused 270 cached packages. The manifest changes add two workspace links. |
| Lint, typecheck and build | `pnpm lint`, `pnpm typecheck` and `pnpm build` passed on Node.js 24.23.0. |
| Unit and HTTP integration | `pnpm test` passed 23 unit and 13 HTTP integration tests. |
| PostgreSQL | `pnpm test:postgres` passed 19 entries on disposable loopback PostgreSQL 17.12 with a physical streaming standby. Verified concurrent enqueue and claims, workspace scope, restricted role grants, primary identity, reference and epoch fencing, cancellation, renewal crossing expiry while blocked, retries, dead-letter retention, and migration and RLS regressions. |
| Worker process | Included in the 19 PostgreSQL entries. The compiled worker passed readiness, heartbeat, graceful drain, forced termination and reclaim, retry exhaustion, permanent failure, active cancellation, permission revocation, job timeout and recovery after the drain deadline. On Windows, IPC invokes the process's registered SIGTERM handler for the graceful cases. Forced process termination was tested separately. |
| Production smoke | `pnpm test:smoke` passed one test covering the production shell, account and settings routes, headers and liveness. |
| Migration integrity | All 10 pre-F05 migration SHA-256 checksums matched the F04 tree using the migrator's CRLF handling. Fresh apply, local upgrade and reapply checks passed. |

The final test runs had zero failures and zero skips. The first PostgreSQL run had seven failing entries, including dependent checks and their parent. The enqueue race fixture had shared a deliberately single-connection router and the schema mismatch fixture had collided with the new tenant version. The corrected fixtures passed on rerun. The toolchain ran in a temporary verification checkout. See resolved [B-004](BLOCKERS.md#b-004--f051-pnpm-registry-access-in-the-local-sandbox) and [B-005](BLOCKERS.md#b-005--f051-windows-postgresql-launcher). Hosted PostgreSQL, migrations and deployment were outside this local checkpoint.

Next action is maintainer review of the local F05.1 commit on `f04/workspace-shell`. Keep further F05 work pending separate direction.

## 2026-12-05 · F05.2 transactional outbox and reliable event dispatch

Started from clean `f04/workspace-shell` at `7863989a3a028dd5f1ddb3eede11e4424de72087`. The locally recorded origin tip already matched that commit. The approved scope covers the tenant outbox and dispatch to F05.1 jobs. The control database remains the routing and authorization authority.

Added tenant migration `0005_transactional_outbox.sql` with workspace-bound event receipts, bounded payloads, due and retention indexes, restricted publisher and dispatcher routines, and schema-owner replay with an audit entry. Added the event registry in `packages/contracts/src/events.ts`, the producer in `packages/db/src/workspace-outbox.ts`, and the worker dispatcher in `apps/worker/src/dispatcher.ts`. Updated the workspace router, worker store and runner, schema gate, unit and integration tests, PostgreSQL test harness, and architecture, security, migrations, worker and outbox operations docs. Existing dependencies and the lockfile are unchanged. [D-013](DECISIONS.md#d-013--resolve-tenant-outbox-events-and-enqueue-jobs-in-one-transaction)

The internal settings removal command writes an empty version 1 event in the settings transaction. The dispatcher checks current actor access and route, locks the due event at its expected revision, and writes its F05.1 probe job and event acknowledgement in one tenant transaction. A retained event ID is the job key within the queue's tenant scope. All successfully dispatched events remain ineligible for replay during retention. Pending events survive interruptions, and transient failures retry up to eight recorded attempts. Delivery is at least once. The probe has no aggregate ordering dependency, so scheduling and retries can change its completion order.

| Check | Actual result |
| --- | --- |
| Lint, typecheck and build | `pnpm lint`, `pnpm typecheck` and `pnpm build` passed on Node.js 24.23.0 and pnpm 11.7.0. |
| Unit and integration | `pnpm test` passed 24 unit and 14 integration tests. |
| PostgreSQL | `pnpm test:postgres` passed 20 entries on loopback PostgreSQL 17.12 with two tenant shard databases and a physical streaming standby. Verified settings and event rollback, concurrent producer and dispatcher behavior, deduplication, route and revision fences, actor revocation, retry and dead letters, replay audit, retention and negative database grants. F05.1 and RLS regressions passed. |
| Process verification | Included in the PostgreSQL run. The fault process stopped before enqueue, after enqueue before commit, and after commit. A replacement worker recovered pending events. Two concurrent compiled worker processes dispatched and executed jobs on both shards. Existing F05.1 worker health, heartbeat, graceful shutdown and crash tests passed. |
| Migration integrity | All 12 F05.1 migration checksums match the starting commit using the migrator's CRLF handling. Fresh initialization, incremental tenant version 4 to 5 migration and repeat application passed. |
| Production smoke | `pnpm test:smoke` passed one test. |

Final runs had zero failures and zero skips. The first PostgreSQL run reported one F05.2 test failure and its parent because the Windows IPC message callback included a second argument. The corrected assertion passed on rerun. Verification used the temporary checkout and previously verified local toolchain. Both PostgreSQL processes shut down cleanly. [Infrastructure blockers](BLOCKERS.md)

The control authorization decision and tenant write use separate transactions. Local route locks fence the enqueue, and the job worker rechecks actor access before execution. Control-plane event producers, provider side effects and cross-shard dispatch remain outside F05.2. Hosted fixture, recovery, delivery and production readiness remain open.

Next action is maintainer review of the local F05.2 commit on `f04/workspace-shell`. The next recommended milestone is F05.3 webhook ingestion, pending separate direction.

## 2026-12-06 · F05.3 Secure Webhook Ingestion and Processing

Resumed `f04/workspace-shell` at `9c2bfcda9ce5819ebc7122d926d8a55d3c64b1d7`, the local record of the origin tip and the F05.2 checkpoint. Reviewed the 17 modified tracked files and nine untracked files from the interruption. Recovered the verification inputs, reinstalled from the previously verified cache in `%TEMP%/marketing-f053-recheck` and checked the copied files against the working tree. [B-006](BLOCKERS.md#b-006--f053-interrupted-toolchain-and-dependency-links)

### Implementation and changed files

- API ingress and adapter in `apps/api/src/{app,http-security,index,webhook-adapters,webhooks}.ts` and contracts in `packages/contracts/src/{events,index,jobs,webhooks}.ts`. Enforced signed raw bytes, a timestamp window, bounded JSON input, source and concurrency limits and explicit test-only configuration.
- Database routing, schema gates and producer and worker interfaces in `packages/db/src/{index,job-worker,router,schema-version,webhooks,workspace-jobs,workspace-outbox}.ts`, with control migration `0009_webhook_bindings.sql` and tenant migration `0006_webhook_receipts.sql`. Permanently bound the provider account and resource to the original scope and committed the receipt with its outbox event. Used the receipt ID to deduplicate downstream jobs. [D-014](DECISIONS.md#d-014--route-signed-webhook-events-through-durable-provider-bindings)
- Worker authorization, settlement and telemetry in `apps/worker/src/{dispatcher,handlers,runner}.ts`. Rechecked the binding before dispatch and execution, on heartbeat and before successful settlement. The synthetic probe has no external side effects.
- Added `tests/webhook-fixture.mjs`, `tests/unit/webhooks.test.mjs`, `tests/integration/webhooks.test.mjs` and `tests/postgres/webhooks.mjs`. Updated the unit migration assertions, PostgreSQL migration and fixture runner, and outbox process helpers in `tests/unit/database.test.mjs` and `tests/postgres/{database.test,outbox}.mjs`.
- Updated architecture, security, migration, worker and outbox documentation and completed the [webhook operations runbook](docs/WEBHOOKS.md). Updated task, blocker and decision records. The dependency manifests and lockfile retain their prior versions.

### Verification

| Check | Verified result |
| --- | --- |
| Toolchain | Node.js 24.23.0 and pnpm 11.7.0. Frozen offline install passed the cached supply-chain policy check and reused all 270 packages. |
| Lint, typecheck, build | `pnpm lint`, `pnpm typecheck` and `pnpm build` passed. |
| Unit and integration | `pnpm test` passed 25 unit and 17 integration tests. |
| PostgreSQL | `pnpm test:postgres` passed 21 entries on PostgreSQL 17.12 with two tenant shard databases and a physical streaming standby. The compiled API and independent workers verified concurrent duplicate delivery, conflicting payload rejection, receipt and outbox rollback at commit, lost acknowledgement recovery, downstream deduplication, revocation before dispatch and during execution, worker termination and reclaim, retry exhaustion, audited outbox replay and receipt pruning. Restricted grants and the existing FORCE RLS regressions passed. |
| Migration integrity | All 13 prior SHA-256 checksums matched F05.2 in the workspace and verification checkout using the migrator's CRLF handling. Clean initialization, control version 8 to 9 and tenant version 5 to 6 upgrades, and repeat application passed. |
| Production smoke | `pnpm test:smoke` passed one test. |

The first complete suite had zero failures and zero skips. Early attempts failed because of an incomplete dependency tree, TypeScript declaration errors (TS1360, TS2344 and TS2742) and an unused test import. The incomplete build also produced two PostgreSQL test-file startup failures and a smoke connection reset. Reinstalling with the verified cache and correcting the code and fixture resolved those failures. A fresh loopback cluster replaced the interrupted database files. [B-006](BLOCKERS.md#b-006--f053-interrupted-toolchain-and-dependency-links) · [B-007](BLOCKERS.md#b-007--f053-interrupted-postgresql-cluster)

The next PostgreSQL run passed 19 entries and failed the webhook case and its parent, with zero skips. Terminating the worker also interrupted an earlier job, whose valid second attempt failed the fixture's one-attempt assertion. After sequencing the fixture's earlier work before the intentional termination, lint and all 21 PostgreSQL entries passed on rerun. The final checks also verified the chunked request limit, strict challenge query parsing and the exact startup error when a synthetic secret is configured outside tests. The final results have zero failures and zero skips.

The disposable PostgreSQL standby and primary shut down cleanly after the final run. Ingress rate limits apply per API instance. Control revocation can race with a transaction that already received authorization. The worker rechecks authorization through execution, and its synthetic handler makes no external writes. Hosted verification remains outside this checkpoint. [Security details](docs/SECURITY.md#webhook-ingress)

Next action is maintainer review of the local F05.3 commit on `f04/workspace-shell` against this checkpoint and the webhook runbook.

## 2026-12-06 · F05.4 resumed implementation checkpoint

- Revision: `f04/workspace-shell`, `537984f2aeb0a3c95ef6e0651f1907f34df139c0`; 19 modified tracked files and four new files recovered, no staged changes. Existing implementation preserved.
- Completed review: existing shared verified webhook limiter, source selection, authorization deadline fencing, bounded pools, shard polling cooldown and operational migrations inspected. Runbook draft and six operational scenarios already exist.
- Last verified checkpoint: F05.3 suite recorded above. Recovered F05.4 temporary logs show 25/28 PostgreSQL entries passed; the healthy-shard failure test timed out at initial worker readiness (its parent entries also failed). These are historical logs, not a new verification.
- Pending: diagnose that readiness failure; finish operational/regression coverage; verify all 15 old migration checksums; run lint, typecheck, test, test:postgres, build and test:smoke; complete handoff documents; review staged diff and commit locally. F06 remains untouched.
- Current failure: `Timed out waiting for worker before outage` in `tests/postgres/operations.mjs`. Toolchain and temporary PostgreSQL state still require inspection; no hosted connections authorized.
- Next required command: inspect recovered toolchain and loopback cluster, hash-check the verification copy against every current tracked and scoped untracked source file, then reproduce the worker readiness failure with sanitized process logs.
- Remaining blockers: hosted B-002/B-003 and existing delivery/MFA/release gates remain; no new external blocker established.

## 2026-12-10 · F05.4 recovery and migration integrity checkpoint

- Recovered branch `f04/workspace-shell` at `537984f2aeb0a3c95ef6e0651f1907f34df139c0`, with 20 modified tracked files and four untracked source files. Preserved the interrupted implementation; no reset, restore or clean performed.
- All 15 pre-F05.4 SQL migration checksums match that commit after the migrator's CRLF normalization. Both new migrations remain under review and unverified in this session.
- Recovered Node.js 24.23.0 and PostgreSQL 17.12 from existing cached archives in `%TEMP%/marketing-f054-resume-tools`. pnpm 11.7.0 is available through its existing `pnpm.mjs` entry point. No application environment files were loaded.
- The recovered `%TEMP%/marketing-f053-recheck` dependency tree passed incremental install but failed compilation with missing Express type members. Created `%TEMP%/marketing-f054-resume-verify`, copied and hash-checked all 157 tracked/scoped new files, and completed a clean offline frozen install (270 cached packages, zero downloads). This repeats resolved B-006; no dependency or lockfile changes.
- Initialized fresh disposable loopback primary/physical standby under `%TEMP%/marketing-f054-resume-pg`, ports 55473/55474. Direct hidden PostgreSQL processes avoid the known Windows launcher issue B-005. Standby created by copying the stopped fresh primary because the cached bundle lacks `pg_basebackup`.
- Added bounded, field-filtered process diagnostics to the process test helper to investigate the previous worker readiness timeout. Corrected the concurrency fixture to count only running jobs. Neither change is verified yet.
- Next action: finish the clean build, confirm standby streaming, run the PostgreSQL suite with `TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55473/postgres` and replica on 55474, diagnose readiness using sanitized diagnostics, then finish coverage and all six required checks. F05.4 remains open; no hosted connections, push, deployment or F06 work.

### F05.4 diagnostic checkpoint

- Clean build and initial lint passed. The physical standby confirmed streaming WAL. First PostgreSQL run: 23 passed, 5 failed (including parent entries), zero skips. Failures were an outbox worker startup timeout, one unexpected ingress response, and the recovered shard-failure readiness timeout.
- Diagnosed the repeated readiness failure: the proxy callback read a mutable URL after its port was changed to the proxy's port, recursively connecting to itself. Fixed the fixture by retaining the upstream port. No production worker readiness relaxation.
- Second PostgreSQL run: 26 passed, 3 failed (one scenario and its parents), zero skips. Outbox startup and shared ingress passed. Added operational grants/retention checks passed, including 500-row cleanup bounds, live sessions/proofs/jobs and active replay audit preservation. The remaining failure was producer pool admission in the healthy-shard backlog fixture: it used the harness's single-connection router for two concurrent producers. Sized that fixture's router to three and its API pools to five; the separate two-connection saturation test remains unchanged.
- Added refused and stalled PostgreSQL startup scenarios, running-only concurrency sampling and failure-safe sampler cleanup. Added an HTTP regression for concurrent readiness probe sharing. These latest changes await verification.
- Next action: synchronize updated files into `%TEMP%/marketing-f054-resume-verify`, rerun PostgreSQL, complete final lint/typecheck/test/build/smoke, finish decision/task/blocker records and review/commit the tested diff locally.

### F05.4 operational scenarios verified; revocation race follow-up

- Third PostgreSQL run: 27 passed, 2 failed (webhook regression and parent), zero skips. All seven F05.4 operational scenarios passed. Refused connections, stalled startup, schema mismatch and recovery preserved healthy-shard progress; 16 jobs completed with observed maximum running concurrency of two. Shared two-process ingress admitted exactly 60 of 80 requests. Both 3,000-row query-plan checks used their due indexes.
- The webhook revocation case observed two attempts instead of one. A binding can be revoked between the heartbeat's control check and the store's fresh renewal check. Renewal correctly denies, but the runner classifies that loss as retryable. Retry settlement previously did not reauthorize, allowing an unnecessary second claim before permanent denial.
- Updated the store to reauthorize non-permanent settlement, converting a revoked retry to `permission_revoked` at that durable boundary. Added a direct regression for retry settlement after revocation, preserving one attempt. This code change remains unverified until the final suite.
- Documentation now describes the operational guarantees, 10/7 migration requirements, finite revocation race, replay/retention, connection budgets and hosted release gates. D-015 records the durable design. Next action: run the full suite on the synchronized verification copy, then record actual outcomes and commit locally if all required checks pass.

### F05.4 final suite in progress

Final source synchronized and hash-checked against `%TEMP%/marketing-f054-resume-verify`. `pnpm lint` and `pnpm typecheck` passed after the settlement change. The sequential verification runner is executing `pnpm test`, then `pnpm test:postgres`, `pnpm build` and `pnpm test:smoke`, stopping on any failure. Logs are `%TEMP%/marketing-f054-resume-tools/final-*.log`. PostgreSQL remains disposable loopback only (55473 primary, 55474 streaming standby). Next action on interruption: inspect those log endings and process state, preserve passed evidence and fix any failure before proceeding to the local commit. Task status remains open until all commands complete successfully.

The runner stopped at `pnpm test`: 25 unit tests passed, HTTP reported 18 passes and one process startup failure, zero skips. The onboarding test process reported `FATAL ERROR: Committing semi space failed. Allocation failed - JavaScript heap out of memory`; no assertion result was produced in that process. [B-008](BLOCKERS.md#b-008--f054-concurrent-node-test-process-allocation-failure) records the exact observed limitation. Next action: rerun the full unchanged `pnpm test` with `NODE_OPTIONS=--max-semi-space-size=4`, then continue PostgreSQL/build/smoke. Preserve lint/typecheck passes and the failed test log.

The full `pnpm test` rerun passed all 25 unit and 19 HTTP integration tests with zero failures/skips using the smaller young-generation heap. No test or package script was changed to resolve the allocation failure. B-008 is resolved; ordinary Node settings resumed for the remaining commands. Log: `%TEMP%/marketing-f054-resume-tools/verified-test.log`. Lint/typecheck remain passed. Next action: complete `verified-test-postgres.log`, `verified-build.log` and `verified-test-smoke.log`, verify copy and migration integrity, update final handoff and commit locally.

`pnpm test:postgres` passed all 29 entries with zero failures/skips after the retry-settlement fix. Both new migrations passed fresh initialization, upgrades from control 9 / tenant 6 and repeat apply. The full F02–F05 regression suite and all seven operational scenarios passed, including retry settlement after revocation. Shared ingress: 60 admitted/20 rejected of 80 requests across two API processes. Pool saturation: 30 of 32 rejected with a two-connection cap, followed by terminated-connection recovery. Healthy-shard backlog: 16 jobs in 1,367 ms, observed maximum running two. Synthetic 3,000-row plans used `jobs_claim_order` (0.155 ms execution) and `outbox_due` (0.107 ms). These are local bounded measurements, not production capacity estimates. Log: `%TEMP%/marketing-f054-resume-tools/verified-test-postgres.log`. Build and smoke remain pending; next action is finish those commands, stop the disposable clusters, finalize handoff and commit.

## 2026-12-10 · F05.4 final local verification

Completed the recovered implementation on `f04/workspace-shell`, starting from `537984f2aeb0a3c95ef6e0651f1907f34df139c0`. Preserved the interrupted changes, fixed the recursive test proxy and producer sizing, added bounded process diagnostics, retention/privilege/readiness regressions and closed the retry-settlement revocation race. F05 and F05.4 are complete for the local infrastructure scope; F06 was not started.

Changed files cover API ingress/readiness/telemetry in `apps/api/src/{app,index,webhooks}.ts`; worker shard lanes, cooldown and maintenance in `apps/worker/src/runner.ts` and its environment template; configuration and database authorization, routing, pools and schema gates in `packages/config/src/index.ts` and `packages/db/src/{auth,connection,directory,job-worker,pool-cache,router,schema-version,webhooks}.ts`; both operational SQL migrations; unit/HTTP/PostgreSQL regression fixtures; the architecture, security, migration, worker, outbox, webhook and new F05 operations runbooks; and task, blocker, decision and checkpoint records. Dependency manifests and lockfile are unchanged. [D-015](DECISIONS.md#d-015--bound-distributed-admission-and-authorization-without-cross-database-transactions)

| Command/check | Actual final result |
| --- | --- |
| Toolchain/install | Node.js 24.23.0, pnpm 11.7.0; clean offline frozen install reused 270 cached packages with zero downloads. |
| `pnpm lint` | Passed, zero warnings. |
| `pnpm typecheck` | Passed all workspaces after the settlement change. |
| `pnpm test` | Passed 25 unit and 19 HTTP integration tests, zero failures/skips. Only this command used `NODE_OPTIONS=--max-semi-space-size=4` after the documented allocation failure; no tests disabled. |
| `pnpm test:postgres` | Passed all 29 entries, zero failures/skips, on fresh disposable loopback PostgreSQL 17.12 with two tenant databases and a physical streaming standby. Includes all seven F05.4 operational scenarios and F02–F05 regressions. |
| `pnpm build` | Passed all workspaces, including optimized Next.js production build, with ordinary Node settings. |
| `pnpm test:smoke` | Passed one production smoke test, zero failures/skips, with ordinary Node settings. |
| Migration integrity | All 15 earlier SHA-256 checksums match the starting commit using migrator CRLF normalization. Fresh apply, 9/6 to 10/7 upgrade and repeat apply passed. |
| Cleanup | Disposable standby and primary both stopped cleanly through `pg_ctl stop -m fast -w`. No hosted database connections. |

New normalized migration SHA-256 values:

- Control `0010_operational_security.sql`: `31ede7ead3df3cd8ae7d71ffb195bee2fd884b82188d588db3610d66f4064383`.
- Tenant `0007_operational_security.sql`: `68aaa2c7bc5785cac3e2b9637f3d8a01fa0afd8a6f97867bbe9fb0c7af3ef2d1`.

Verification ran in `%TEMP%/marketing-f054-resume-verify`, using an exact source copy excluding application environment files. Final successful logs are `final-lint.log`, `final-typecheck.log`, `verified-test.log`, `verified-test-postgres.log`, `verified-build.log` and `verified-test-smoke.log` under `%TEMP%/marketing-f054-resume-tools`. Earlier failed attempts and diagnoses remain recorded above. Source/code/migration hashes were checked against the verification copy; subsequent edits are handoff documentation only.

No local F05.4 blocker remains. B-006 recurrence and [B-008](BLOCKERS.md#b-008--f054-concurrent-node-test-process-allocation-failure) are resolved. Hosted fixtures/reader access [B-002](BLOCKERS.md#b-002--hosted-f02-fixture-and-reader-verification), hosted recovery [B-003](BLOCKERS.md#b-003--hosted-neon-recovery-readiness), delivery, MFA, Linux deployment termination, clock drift and hosted monitoring/load/release evidence remain separate gates. The cross-database authorization race is bounded by the documented deadline, not eliminated. Only synthetic handlers without external side effects are enabled.

Next action: review staged paths and diff, commit the verified F05.4 implementation with these handoff files locally, then give the reviewer the resulting commit ID on `f04/workspace-shell`. Maintainer review is the next task; do not deploy, push, merge or start F06 without separate direction.

## 2026-12-10 · F06.1 initial working checkpoint

Started from clean `f04/workspace-shell` at `590446d3cd712a17f73a80fe50e0faa8485ad476`. Focused review inspected F05.4 webhook admission, immutable control bindings, authorization deadlines, tenant triggers, retention, worker store and connection pools; no material defect identified in those inspected paths. The documented cross-database authorization window remains.

Added draft shared provider definitions, capability intersection, adapter metadata and lifecycle rules in `packages/contracts/src/providers.ts`, exported from `index.ts`, with `tests/unit/providers.test.mjs`. All real providers remain disabled. The contracts are not yet connected to a tenant-authorized service or durable connection model. No migrations or credentials were added. The [working checkpoint](F06.1-CHECKPOINT.md) lists the remaining requirements and exact next action.

The pinned Node 24.23.0 with the existing verification tree's TypeScript compiler built the contracts; the focused provider test passed 3/3. An initial compile failed with TS2580 and passed after correction. PowerShell blocked `pnpm.ps1`; the `pnpm.cmd` invocation attempted dependency repair and encountered registry `EACCES` before it was interrupted. This resembles resolved B-006; a clean offline verification tree is the next recovery step. The required lint, full typecheck, test, PostgreSQL, build, smoke and migration checks have not been run for F06.1. No task completion or commit is claimed. Existing hosted and release blockers remain unchanged.

### F06.1 verification environment resumed

Created `%TEMP%/marketing-f061-clean` from the baseline archive with the draft source and test files and no local environment files. Pinned pnpm 11.7.0 completed an offline frozen install using the prior verified store: all 270 packages reused, none downloaded. `pnpm lint` and `pnpm typecheck` passed on the draft. Subsequently tightened the reserved synthetic provider ID and added a production-runtime rejection test; `pnpm test:unit` passed 29/29 with no skips. Lint and typecheck need rerunning after that edit. All 17 existing migration files match the baseline after line-ending normalization; no F06.1 migration exists. A second command accidentally run in the original checkout attempted registry GETs and was interrupted; the successful run used the clean offline tree. The [working checkpoint](F06.1-CHECKPOINT.md) records the remaining connection, ownership, authorization, integration and verification work. F06.1 remains open.

### F06.1-B recovery and tenant metadata checkpoint

Backed up all eight recovered files outside the repository with matching SHA-256 hashes. With the user's approval, recovered pnpm 11.7.0; pinned Node 24.23.0 and a frozen offline install reused all 270 packages without downloading dependencies. Root and workspace links were checked. `pnpm lint`, `pnpm typecheck` and `pnpm test:unit` passed (29/29). All 17 prior migration checksums matched the baseline using normalized SHA-256.

Added an incomplete tenant connection service and migration 0008. A focused test on disposable loopback PostgreSQL passed for migration application, scoped isolation, FORCE RLS, revision and deadline enforcement, and denied activation. Trusted external resource ownership, webhook integration and full connection authorization remain open; the service must not be treated as a complete provider connection implementation. The [working checkpoint](F06.1-CHECKPOINT.md) records the remaining work, test limitations and next action. F06.1 remains open.

## 2026-12-12 · F06.1-B focused verification

Resumed `f04/workspace-shell` at `590446d3cd712a17f73a80fe50e0faa8485ad476` without discarding recovered changes. Read the completed interrupted log first: 29 passes, two failures (one outbox assertion and its parent), one standby skip. Worker-schema and replica-fixture corrections and strict shared ingress had already passed. No disposable PostgreSQL/Node processes remained. B-009 temporary-tool loss recurred; the exact three pinned archives were recovered from SHA-512-verified cache without downloading or repairing dependencies.

This resume changed only verification and handoff files: `tests/postgres/connections.mjs` adds explicit privileged routine owner/search-path/ACL assertions and mismatched worker-scope/proof denials; `tests/postgres/outbox.mjs` compares its existing 100 ms ceiling using PostgreSQL's scheduling clock. Clock skew was not measured in the interrupted failure. The preserved implementation covers contracts/registry, primary connection repository and policy, router/ingress/worker integration, control 0011 and tenant 0008, schema versions, and migration/security fixtures. D-016 records the verified ownership design.

Sequential PostgreSQL verification passed **33 of 34 entries, zero failures/cancellations, one existing real-standby skip**, including all four F06.1-B subtests and standalone tenant migration/lifecycle. Shared ingress admitted exactly 60/80 and rejected 20/80. Tests cover trusted reservation and immutable ownership, capability intersection, scoped primary authorization, partial/stale proofs, lifecycle concurrency, deadline rollback, revocation, linked ingress/outbox/worker renewal and settlement, exact routine ACLs and denial of direct tenant-table access. Fresh, repeated and 10/7-to-11/8 migrations passed. All 17 baseline normalized SHA-256 values match; both new hashes are recorded in [the checkpoint](F06.1-CHECKPOINT.md).

Prior pinned typecheck, 29/29 unit tests, 19/19 HTTP integration tests and API/worker builds remain valid evidence and were not repeated. Lint passed after the test edits. Full production build/smoke outcomes are recorded in the final checkpoint below when complete. Test commands ran sequentially; pnpm used process-local `pnpm_config_verify_deps_before_run=warn` to preserve dependencies. Manifests and lockfile are unchanged.

Logs and the complete migration hash manifest are under `%TEMP%/f061-verification-20261212`; recovered old logs are under `evidence-recovered`. Verified security snapshot: `C:/Users/kj871/Documents/marketing-saas-f061-verified-20261212-security` (21 source files matched SHA-256). Fresh PostgreSQL stopped cleanly; old data/logs remain untouched.

F06.1-B focused local verification is complete. Physical streaming standby was not configured in this run; fallback/reject and replica-mode authorization denial passed. Overall F06.1 remains open. Real providers remain disabled; cross-database revocation remains bounded by the existing two-second deadline, not atomic. Hosted B-002/B-003 and public release gates remain open. No hosted database, deployment, push, merge or F06.2 work. Next action: finish final local build/smoke evidence, review and commit the tested handoff locally, then stop for maintainer review.

Final evidence: full production build passed all workspaces; production smoke passed 1/1 with zero failures/skips. PostgreSQL remained stopped. Final verified source/handoff snapshot: C:/Users/kj871/Documents/marketing-saas-f061-verified-20261212-final. All focused work is complete; next action is maintainer review of the local commit, then separately scope any remaining F06.1 work. Do not start F06.2.
