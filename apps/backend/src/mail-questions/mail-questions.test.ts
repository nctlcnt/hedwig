import assert from 'node:assert/strict';
import type { InlineKeyboardMarkup } from 'grammy/types';
import { openDatabase, saveEmailBodyCache, saveMessage } from '../db.js';
import type { MailGateway } from '../gateway/mail-gateway.js';
import type { Notifier } from '../notifications/notifier.js';
import { enqueueNotification } from '../notifications/outbox-store.js';
import { saveTelegramMessageMail } from '../telegram/store.js';
import { renderTelegramView, type TelegramMessage } from '../telegram/views.js';
import type { AppConfig, EmailMessage } from '../types.js';
import { createMailAnswerer, parseMailAnswer, type MailQuestionInput } from './answerer.js';
import { createMailQuestionService, type MailQuestionService } from './service.js';

assert.equal(createMailAnswerer({ classifier: { provider: 'rule', llm: { apiKey: 'key' } } } as AppConfig), undefined);
assert.deepEqual(parseMailAnswer(JSON.stringify({ answer: ' ok ', suggestedQuestions: ['a', 2, 'x'.repeat(121), 'b', 'c', 'd'] })),
  { answer: 'ok', suggestedQuestions: ['a', 'b', 'c'] });
assert.throws(() => parseMailAnswer('{"answer": "  "}'), /no answer/);
assert.throws(() => parseMailAnswer('private mail'), { message: 'The model returned invalid JSON' });

const db = openDatabase({ database: { path: ':memory:' } } as AppConfig);
const chat = { botId: 1, ownerUserId: 2, chatId: 3 };
const notifier = { platform: 'fake', digestDestination: 'chat', realtimeDestination: 'chat' } as Notifier;
const email: EmailMessage = {
  id: 'm1', accountId: 'primary', accountEmail: 'me@example.test', threadId: 't1', labelIds: [], headers: [],
  subject: 'Visa update', from: 'office@example.test', date: new Date('2026-12-01'), snippet: '', text: 'Cached body', gmailUrl: ''
};
saveMessage(db, email.accountEmail, email);
saveEmailBodyCache(db, email);
saveMessage(db, email.accountEmail, { ...email, id: 'gone', accountId: 'removed' });

let fetches = 0;
const gateway = {
  listAccounts: () => [{ id: 'primary', displayName: 'Primary' }],
  async getMessage() { fetches += 1; return { ...email, text: 'Fetched body' }; }
} as unknown as MailGateway;
const asked: MailQuestionInput[] = [];
let failure: Error | undefined;
let service = createService();

const mail = { mailId: 'primary:m1' };
assert.doesNotMatch(JSON.stringify(renderTelegramView(db, chat, { kind: 'mail', mail })), /问 AI/);
assert.match(JSON.stringify(renderTelegramView(db, chat, { kind: 'mail', mail }, true)), /问 AI/);
assert.equal(renderTelegramView(db, chat, { kind: 'ask', mail }), undefined);
const menu = renderTelegramView(db, chat, { kind: 'ask', mail }, true)!;

// A replayed tap is answered once, and the menu itself is not replaced.
const preset = action(menu, '总结接下来可以做的行动');
assert.ok(Buffer.byteLength(preset) <= 64);
await tap(preset, 'tap-1');
await tap(preset, 'tap-1');
assert.equal(asked.length, 1);
assert.equal(asked[0]!.email.body, 'Cached body');
assert.equal(asked[0]!.question, '总结接下来可以做的行动');
const first = take();
assert.equal(first.length, 1);
assert.match(first[0]!.text, /关于：Visa update[\s\S]+Answer 1/);
assert.doesNotMatch(JSON.stringify(first[0]!.keyboard), /ask:next:1:actions/);

// A suggested question keeps the conversation, also after the body cache expired.
db.prepare('delete from email_body_cache').run();
await tap(action(first[0]!, 'Suggested 1?'), 'tap-2');
assert.equal(fetches, 1);
assert.equal(asked[1]!.email.body, 'Fetched body');
assert.deepEqual(asked[1]!.earlier, [{ question: '总结接下来可以做的行动', answer: 'Answer 1' }]);
const { key: answerKey } = db.prepare(`
  select notification_key as key from notification_outbox where notification_key like '["mail-answer",%' order by id desc limit 1
`).get() as { key: string };
deliver(answerKey, 20);

// Replies work on an answer, a realtime alert, and a message that shows a mail.
await reply('为什么？', 20, 1);
assert.equal(asked[2]!.earlier.length, 2);
enqueueNotification(db, notifier, 'realtime', 'primary:m1', [{ key: 'message', payload: {} }]);
deliver('primary:m1', 21);
await reply('这是什么？', 21, 2);
assert.deepEqual(asked[3]!.earlier, []);
saveTelegramMessageMail(db, chat, 22, { kind: 'mail', mail });
await reply('详情？', 22, 3);
assert.equal(asked.length, 5);
saveTelegramMessageMail(db, chat, 22, { kind: 'overview', snapshotId: 1 });
assert.match(service.handleReply!('详情？', 22, 4)!.message.text, /无法确定/);
assert.match(service.handleReply!('详情？', undefined, 4)!.message.text, /无法确定/);
assert.match(service.handleReply!('长'.repeat(1001), 21, 4)!.message.text, /不能超过/);
take();

// Failures are reported without details and can be retried.
failure = new Error('private mail excerpt');
await reply('会失败吗？', 21, 5);
const failed = take().at(-1)!;
assert.match(failed.text, /没有成功回答/);
assert.doesNotMatch(failed.text, /private/);
failure = undefined;
await tap(action(failed, '重试'), 'tap-3');
assert.match(take()[0]!.text, /Answer 6/);

// A question that was accepted before a shutdown is answered after the restart.
service.stop();
service.handleReply!('重启？', 21, 6)!.run!();
assert.equal(asked.length, 6);
service = createService();
service.resume();
await service.idle();
assert.equal(asked.at(-1)!.question, '重启？');
take();

enqueueNotification(db, notifier, 'realtime', 'removed:gone', [{ key: 'message', payload: {} }]);
deliver('removed:gone', 23);
await reply('还在吗？', 23, 7);
assert.match(take().at(-1)!.text, /已经不存在/);
assert.equal(service.handleCallback!('cleanup:list:1', 'x'), undefined);
assert.equal(service.handleCallback!('ask:next:999:0', 'x'), undefined);
assert.equal(service.handleCallback!(`ask:actions:${'A'.repeat(22)}`, 'x'), undefined);
db.close();
console.log('mail-questions/mail-questions.test.ts: all assertions passed');

function createService(): MailQuestionService {
  return createMailQuestionService(db, gateway, async (input) => {
    if (failure) throw failure;
    asked.push(input);
    return { answer: `Answer ${asked.length}`, suggestedQuestions: [`Suggested ${asked.length}?`] };
  }, notifier, { ...chat, timezone: 'Australia/Sydney', wakeOutbox() {} });
}

async function tap(data: string, id: string): Promise<void> {
  const result = service.handleCallback!(data, id);
  assert.ok(result && 'toast' in result);
  result.run?.();
  await service.idle();
}

async function reply(text: string, messageId: number, updateId: number): Promise<void> {
  service.handleReply!(text, messageId, updateId)!.run!();
  await service.idle();
}

function deliver(key: string, messageId: number): void {
  const { changes } = db.prepare("update notification_outbox set status = 'sent', message_id = ? where notification_key = ?").run(String(messageId), key);
  assert.equal(changes, 1, key);
}

function take(): TelegramMessage[] {
  const rows = db.prepare("select payload_json as payload from notification_outbox where status = 'pending' order by id").all() as { payload: string }[];
  db.prepare("update notification_outbox set status = 'sent' where status = 'pending'").run();
  return rows.map(({ payload }) => JSON.parse(payload) as TelegramMessage);
}

function action(message: TelegramMessage, label: string): string {
  const button = (message.keyboard as InlineKeyboardMarkup).inline_keyboard.flat().find(({ text }) => text === label);
  assert.ok(button && 'callback_data' in button, `expected button ${label}`);
  return button.callback_data;
}
