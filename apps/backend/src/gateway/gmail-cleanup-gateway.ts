import { google } from 'googleapis';
import { createGmailAuth, getMessage } from '../gmail.js';
import { httpStatus, withRetry } from '../retry.js';
import type { AppConfig, GmailAccountConfig, GmailClient } from '../types.js';
import type { CleanupMailGateway } from './cleanup-mail-gateway.js';

const MODIFY_SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://mail.google.com/'];
const REQUEST_TIMEOUT_MS = 30_000;

export function createGmailCleanupGateway(config: AppConfig): CleanupMailGateway {
  if (!config.cleanup) throw new Error('Gmail cleanup is disabled');
  const accounts = new Map(config.google.accounts.map((account) => [account.id, connect(config, account)]));
  const find = (accountId: string): Connection => {
    const account = accounts.get(accountId);
    if (!account) throw new Error('Unknown Gmail account');
    return account;
  };
  const messages = (accountId: string): GmailClient['users']['messages'] => find(accountId).gmail.users.messages;

  return {
    async canModify(accountId) {
      const { auth } = find(accountId);
      const { token } = await withRetry(() => auth.getAccessToken());
      if (!token) return false;
      const { scopes } = await withRetry(() => auth.getTokenInfo(token));
      return scopes.some((scope) => MODIFY_SCOPES.includes(scope));
    },
    getMessage(accountId, accountEmail, gmailId) {
      const { gmail, account } = find(accountId);
      return withRetry(() => getMessage(gmail, account, accountEmail, gmailId));
    },
    async getLabels(accountId, gmailId) {
      try {
        const { data } = await withRetry(() => messages(accountId).get({ userId: 'me', id: gmailId, format: 'minimal' }));
        return data.labelIds ?? [];
      } catch (error) {
        if (httpStatus(error) === 404) return null;
        throw error;
      }
    },
    async trash(accountId, gmailId) {
      await withRetry(() => messages(accountId).trash({ userId: 'me', id: gmailId }));
    },
    async untrash(accountId, gmailId) {
      await withRetry(() => messages(accountId).untrash({ userId: 'me', id: gmailId }));
    },
    async removeFromInbox(accountId, gmailId) {
      await withRetry(() => messages(accountId).modify({ userId: 'me', id: gmailId, requestBody: { removeLabelIds: ['INBOX'] } }));
    },
    async returnToInbox(accountId, gmailId) {
      await withRetry(() => messages(accountId).modify({ userId: 'me', id: gmailId, requestBody: { addLabelIds: ['INBOX'] } }));
    }
  };
}

type Connection = { account: GmailAccountConfig; auth: ReturnType<typeof createGmailAuth>; gmail: GmailClient };

function connect(config: AppConfig, account: GmailAccountConfig): Connection {
  const auth = createGmailAuth(config, account);
  return { account, auth, gmail: google.gmail({ version: 'v1', auth, timeout: REQUEST_TIMEOUT_MS }) };
}
