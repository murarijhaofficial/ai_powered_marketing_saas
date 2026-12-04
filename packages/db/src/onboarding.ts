import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { DatabaseConnection } from "./connection.ts";
import { failure } from "./errors.ts";
import { onboardingVersion, requireRuntimeSchema } from "./schema-version.ts";

type Scope = { organizationId: string; workspaceId: string | null };
type InvitationRole = "admin" | "member" | "editor" | "viewer";
type Invitation = {
  id: string;
  email: string;
  role: InvitationRole;
  expiresAt: string;
  sentAt: string;
  sendCount: number;
  status: "pending" | "expired" | "accepted" | "revoked";
};
type Issued = { status: "limited" | "suppressed" } |
  { status: "deliver"; id: string; email: string; expiresAt: string };
type Issue = { email: string; role: InvitationRole } | { id: string };

export function createOnboarding(control: DatabaseConnection) {
  function run<T>(readOnly: boolean, query: SQL) {
    return control.transaction(readOnly, async (db) => {
      if (await requireRuntimeSchema(db, "control") < onboardingVersion) throw failure("schema_version");
      const { rows: [row] } = await db.execute<{ value: T }>(query);
      if (!row) throw failure("unexpected");
      return row.value;
    });
  }

  const scope = ({ organizationId, workspaceId }: Scope) => sql`${organizationId}::uuid, ${workspaceId}::uuid`;

  return {
    allowAttempt: (key: string) => run<boolean>(false, sql`select control.auth_attempt(${key}, 60) as value`),
    listMemberships: (digest: string, target: Scope, after: string | null) =>
      run<{ id: string; role: InvitationRole | "owner" }[]>(true,
        sql`select control.memberships(${digest}, ${scope(target)}, ${after}::uuid) as value`),
    changeWorkspaceMembership: (digest: string, target: Scope, actorId: string, role: "editor" | "viewer" | null, request: string) =>
      run<void>(false, sql`select control.change_workspace_membership(${digest}, ${scope(target)},
        ${actorId}::uuid, ${role}::text, ${request}::uuid) as value`),
    listInvitations: (digest: string, target: Scope, after: string | null) =>
      run<Invitation[]>(true, sql`select control.list_invitations(${digest}, ${scope(target)}, ${after}::uuid) as value`),
    issue: (digest: string, target: Scope, input: Issue, tokenDigest: string, request: string) =>
      run<Issued>(false, sql`select control.issue_invitation(${digest}, ${scope(target)}, ${"id" in input ? input.id : null}::uuid,
        ${"email" in input ? input.email : null}::text, ${"role" in input ? input.role : null}::text,
        ${tokenDigest}, ${request}::uuid) as value`),
    revoke: (digest: string, target: Scope, inviteId: string, request: string) =>
      run<void>(false, sql`select control.revoke_invitation(${digest}, ${scope(target)}, ${inviteId}::uuid, ${request}::uuid) as value`),
    accept: (digest: string, tokenDigest: string, request: string) =>
      run<boolean>(false, sql`select control.accept_invitation(${digest}, ${tokenDigest}, ${request}::uuid) as value`),
  };
}
