import type { InlineKeyboardButton } from 'grammy/types';
import { DateTime } from 'luxon';
import { getCachedEmailPreview, getStoredMessage, type HedwigDb } from '../db.js';
import type { MailGateway } from '../gateway/mail-gateway.js';
import type { Notifier } from '../notifications/notifier.js';
import { enqueueNotification, findNotificationKey } from '../notifications/outbox-store.js';
import { httpStatus } from '../retry.js';
import type { TelegramFeature } from '../telegram/feature.js';
import { findTelegramMessageMail, findTelegramView, type TelegramPrivateChat } from '../telegram/store.js';
import { gmailButton, limitTelegramText, telegramMessagePart, type TelegramMessage } from '../telegram/views.js';
import type { MailAnswerer } from './answerer.js';
import { isMailQuestionPreset, MAIL_QUESTION_PRESETS } from './presets.js';
import {
  askMailQuestion,
  failMailQuestion,
  findMailQuestion,
  listPendingMailQuestions,
  retryMailQuestion,
  saveMailAnswer,
  type MailQuestion
} from './store.js';

const MAX_QUESTION_LENGTH = 1000;
const MAX_EARLIER_TURNS = 6;
// extractText in gmail.ts cuts bodies at this length.
const STORED_BODY_LIMIT = 8000;
const ANSWER_KEY = 'mail-answer';

type MailQuestionOptions = TelegramPrivateChat & { timezone: string; wakeOutbox(): void };

export type MailQuestionService = TelegramFeature & {
  resume(): void;
  stop(): void;
  idle(): Promise<void>;
};

export function createMailQuestionService(
  db: HedwigDb,
  gateway: MailGateway,
  answer: MailAnswerer,
  notifier: Notifier,
  options: MailQuestionOptions
): MailQuestionService {
  const jobs = new Map<number, Promise<void>>();
  let stopped = false;

  function start(id: number): void {
    if (stopped || jobs.has(id)) return;
    const running = process(id)
      // Raw errors can quote mail or the question.
      .catch((error: unknown) => console.error(`Mail question ${id} failed (${httpStatus(error) ?? 'internal error'})`))
      .finally(() => { jobs.delete(id); });
    jobs.set(id, running);
  }

  async function process(id: number): Promise<void> {
    const question = findMailQuestion(db, id);
    if (question?.status !== 'pending') return;
    try {
      const email = await loadEmail(question.mailId);
      if (!email) {
        finish(question, () => failMailQuestion(db, id), { text: '无法回答：这封邮件已经不存在，或者它的账号已经移除。' });
        return;
      }
      const result = await answer({
        email,
        today: DateTime.now().setZone(options.timezone).toFormat('yyyy-MM-dd cccc ZZZZ', { locale: 'en' }),
        earlier: earlierTurns(question),
        question: question.question
      });
      finish(question, () => saveMailAnswer(db, id, result.answer, result.suggestedQuestions),
        renderAnswer(question, email.subject, result.answer, result.suggestedQuestions));
    } catch (error) {
      console.error(`Mail question ${id} could not be answered (${httpStatus(error) ?? 'internal error'})`);
      finish(question, () => failMailQuestion(db, id), {
        text: `没有成功回答“${limitTelegramText(question.question, 100)}”。`,
        keyboard: { inline_keyboard: [[button('重试', `retry:${id}`)]] }
      });
    }
  }

  function finish(question: MailQuestion, save: () => void, message: TelegramMessage): void {
    db.transaction(() => {
      save();
      enqueueNotification(db, notifier, 'realtime', JSON.stringify([ANSWER_KEY, question.id, question.attempt]), [telegramMessagePart(message)]);
    }).immediate();
    options.wakeOutbox();
  }

  async function loadEmail(mailId: string) {
    const stored = getStoredMessage(db, mailId);
    if (!stored) return undefined;
    let body = getCachedEmailPreview(db, mailId)?.bodyText;
    if (body === undefined) {
      const account = gateway.listAccounts().find(({ id }) => id === stored.accountId);
      const message = account && await gateway.getMessage(account, stored.account, stored.gmailId);
      if (!message) return undefined;
      body = message.text;
    }
    return { from: stored.sender, subject: stored.subject, date: stored.messageDate, body, bodyMayBeTruncated: body.length >= STORED_BODY_LIMIT };
  }

  function earlierTurns(question: MailQuestion): { question: string; answer: string }[] {
    const turns: { question: string; answer: string }[] = [];
    let parentId = question.parentId;
    while (parentId !== null && turns.length < MAX_EARLIER_TURNS) {
      const parent = findMailQuestion(db, parentId);
      if (!parent) break;
      if (parent.answer) turns.unshift({ question: parent.question, answer: parent.answer });
      parentId = parent.parentId;
    }
    return turns;
  }

  function renderAnswer(question: MailQuestion, subject: string, text: string, suggestions: string[]): TelegramMessage {
    const asked = new Set([question.question, ...earlierTurns(question).map((turn) => turn.question)]);
    const rows: InlineKeyboardButton[][] = suggestions.map((suggestion, index) => [
      button(limitTelegramText(suggestion, 60), `next:${question.id}:${index}`)
    ]);
    if (!asked.has(MAIL_QUESTION_PRESETS.actions)) rows.push([button(MAIL_QUESTION_PRESETS.actions, `next:${question.id}:actions`)]);
    const gmail = gmailButton(getStoredMessage(db, question.mailId)?.gmailUrl);
    if (gmail) rows.push([gmail]);
    return {
      text: [
        `关于：${limitTelegramText(subject || '无标题', 150)}\n问：${limitTelegramText(question.question, 200)}`,
        limitTelegramText(text, 3400),
        '回复这条消息可以继续提问。'
      ].join('\n\n'),
      keyboard: { inline_keyboard: rows }
    };
  }

  // Finds the mail, and the earlier answer if there is one, behind a bot message.
  function repliedMail(messageId: number): { mailId: string; parentId: number | null } | undefined {
    const shown = findTelegramMessageMail(db, options, messageId);
    if (shown) return { mailId: shown, parentId: null };
    const key = findNotificationKey(db, notifier, 'realtime', String(messageId));
    if (!key) return undefined;
    // Realtime alerts use the plain mail ID as their key; other keys are JSON arrays.
    if (!key.startsWith('[')) return { mailId: key, parentId: null };
    const [kind, id] = JSON.parse(key) as unknown[];
    const question = kind === ANSWER_KEY && typeof id === 'number' ? findMailQuestion(db, id) : undefined;
    return question && { mailId: question.mailId, parentId: question.id };
  }

  return {
    handleCallback(data, callbackId) {
      const match = /^ask:([a-z]+):([\w-]+)(?::(\w+))?$/.exec(data);
      if (!match) return undefined;
      const [, action, target, choice] = match;
      const running = (id: number) => ({ toast: '正在回答，请稍候。', run: () => start(id) });
      if (action === 'retry') {
        const id = Number(target);
        retryMailQuestion(db, id);
        const status = findMailQuestion(db, id)?.status;
        if (!status) return undefined;
        return status === 'pending' ? running(id) : { toast: '这个问题已经回答。' };
      }
      const requestKey = `callback:${callbackId}`;
      if (action === 'next') {
        const parent = findMailQuestion(db, Number(target));
        const question = isMailQuestionPreset(choice) ? MAIL_QUESTION_PRESETS[choice] : parent?.suggestions[Number(choice)];
        if (!parent || !question) return undefined;
        return running(askMailQuestion(db, requestKey, { mailId: parent.mailId, question, parentId: parent.id }));
      }
      if (!isMailQuestionPreset(action)) return undefined;
      const view = findTelegramView(db, options, `view:${target}`);
      if (view?.kind !== 'ask') return undefined;
      return running(askMailQuestion(db, requestKey, { mailId: view.mail.mailId, question: MAIL_QUESTION_PRESETS[action], parentId: null }));
    },

    handleReply(text, repliedMessageId, updateId) {
      const source = repliedMessageId === undefined ? undefined : repliedMail(repliedMessageId);
      if (!source) {
        return { message: { text: '无法确定您想问哪封邮件。请打开邮件详情，然后点击“问 AI”或回复那条消息。' } };
      }
      const question = text.trim();
      if (!question) return { message: { text: '请在回复中写出您的问题。' } };
      if (question.length > MAX_QUESTION_LENGTH) return { message: { text: `问题不能超过 ${MAX_QUESTION_LENGTH} 个字符。` } };
      const id = askMailQuestion(db, `update:${updateId}`, { ...source, question });
      return { message: { text: '正在回答，请稍候。' }, run: () => start(id) };
    },

    resume() {
      for (const id of listPendingMailQuestions(db)) start(id);
    },
    stop() { stopped = true; },
    async idle() {
      while (jobs.size) await Promise.all(jobs.values());
    }
  };
}

function button(text: string, action: string): InlineKeyboardButton.CallbackButton {
  return { text, callback_data: `ask:${action}` };
}
