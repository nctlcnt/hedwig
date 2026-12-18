import type { TelegramMessage } from './views.js';

// `run` starts background work. The poller calls it after the database change
// and the Telegram offset are committed, so slow work never blocks polling.
export type TelegramFeatureReply = { message: TelegramMessage; run?: () => void };
// Answers a button tap without replacing the message that holds the button.
export type TelegramFeatureToast = { toast: string; run?: () => void };

export type TelegramFeature = {
  handleCommand?(command: string, args: string): TelegramFeatureReply | undefined;
  // Telegram can repeat a callback, so handlers must be idempotent.
  handleCallback?(data: string, callbackId: string): TelegramFeatureReply | TelegramFeatureToast | undefined;
  // The message ID is missing when the owner mentions the bot without replying.
  handleReply?(text: string, repliedMessageId: number | undefined, updateId: number): TelegramFeatureReply | undefined;
};
