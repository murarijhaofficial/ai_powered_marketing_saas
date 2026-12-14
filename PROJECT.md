# AI Marketing SaaS — project charter
Working name only. India-first, global-ready multi-tenant platform for businesses and agencies. Frontend Vercel Next.js; backend Render Express TypeScript; Neon PostgreSQL; pnpm monorepo. Official APIs first; MCP is an optional policy-controlled AI interface, not a replacement for webhooks or durable jobs.

## MVP
Organizations, workspaces, memberships, roles, audit; Meta Facebook/Instagram connection and publishing (subject to approvals); AI caption and hashtag suggestions with source-backed trends distinguished from generated suggestions; calendar and per-channel publishing jobs; website and Meta lead ingestion; LeadFlow-style contacts, leads, pipeline, activity timeline, assignment and follow-ups. Google Ads, LinkedIn, WhatsApp and inbox follow after foundation; full ads mutations require explicit approval. No fake connected states. No unapproved automated spending.

## Definition of done
A feature is complete only with authorization, validation, migrations, error handling, tests, accessibility, documentation and actual verified behavior. Live provider approval and deployment are separate release gates. See TASKS.md.

## Shared development

Codex and ChatGPT use the GitHub repository as the shared record. Codex works and verifies changes in the checkout. ChatGPT reviews the proposed plan, diff or verification evidence tied to a branch and commit. A maintainer can share the six handoff files from that revision if ChatGPT cannot read it directly.

Use the [Windows development workflow](docs/LOCAL-DEVELOPMENT.md) to initialize pinned tools, run local checks and resume from a checkpoint.

| File | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Workflow, verification and secret-handling rules |
| [PROJECT.md](PROJECT.md) | Product scope and definition of done |
| [TASKS.md](TASKS.md) | Ordered backlog and verified completion status |
| [PROGRESS.md](PROGRESS.md) | Dated checkpoints, actual check results and next action |
| [BLOCKERS.md](BLOCKERS.md) | Infrastructure failures, external actions and closure evidence |
| [DECISIONS.md](DECISIONS.md) | Durable implementation and workflow decisions |
