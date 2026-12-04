export type InvitationMessage = {
  id: string;
  email: string;
  organizationId: string;
  workspaceId: string | null;
  expiresAt: string;
  token: string;
};

export interface InvitationDelivery {
  deliver(message: InvitationMessage): Promise<void>;
}

// Only injected by tests. Messages are consumed in process, with no network, logs or HTTP inbox.
export function createLocalInvitationDelivery() {
  const messages: InvitationMessage[] = [];
  return {
    delivery: { async deliver(message) { messages.push(message); } } satisfies InvitationDelivery,
    take: () => messages.splice(0),
  };
}
