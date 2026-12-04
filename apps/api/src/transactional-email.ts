type EmailMessage = {
  email: string;
  expiresAt: string;
  token: string;
};

export type TransactionalEmailMessage = EmailMessage & (
  | { type: "invitation"; id: string; organizationId: string; workspaceId: string | null }
  | { type: "verify-email" | "reset-password" }
);

export interface TransactionalEmail {
  deliver(message: TransactionalEmailMessage): Promise<void>;
}

// Only injected by tests. Messages are consumed in process, with no network, logs or HTTP inbox.
export function createLocalEmailDelivery() {
  const messages: TransactionalEmailMessage[] = [];
  return {
    delivery: { async deliver(message) { messages.push(message); } } satisfies TransactionalEmail,
    take: () => messages.splice(0),
  };
}
