import type { EmailMessage } from '../types.js';

// The only interface that can change Gmail. It is separate from MailGateway so
// that syncing and digests cannot reach a mutation, and it deliberately has no
// permanent delete.
export type CleanupMailGateway = {
  // False when the account's OAuth grant only allows reading.
  canModify(accountId: string): Promise<boolean>;
  getMessage(accountId: string, accountEmail: string, gmailId: string): Promise<EmailMessage | null>;
  // Null when the message no longer exists.
  getLabels(accountId: string, gmailId: string): Promise<string[] | null>;
  trash(accountId: string, gmailId: string): Promise<void>;
  untrash(accountId: string, gmailId: string): Promise<void>;
  removeFromInbox(accountId: string, gmailId: string): Promise<void>;
  returnToInbox(accountId: string, gmailId: string): Promise<void>;
};
