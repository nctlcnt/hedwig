import assert from 'node:assert/strict';
import type { InlineKeyboardMarkup } from 'grammy/types';
import { createDigestRun, openDatabase, saveClassification, saveMessage } from '../db.js';
import type { CleanupMailGateway } from '../gateway/cleanup-mail-gateway.js';
import { createGmailCleanupGateway } from '../gateway/gmail-cleanup-gateway.js';
import type { Notifier } from '../notifications/notifier.js';
import type { TelegramFeatureReply } from '../telegram/feature.js';
import type { TelegramMessage } from '../telegram/views.js';
import type { AppConfig, EmailMessage } from '../types.js';
import { createCleanupDecider, resolveDecision, type CleanupDecider } from './decider.js';
import { createCleanupService, parseKeepReply, type CleanupService } from './service.js';
import { findCleanupBatch, type CleanupRule } from './store.js';

const config = { database: { path: ':memory:' } } as AppConfig;
assert.throws(() => createGmailCleanupGateway(config), /disabled/);

verifyDecisionRules();
await verifyDeciderRequest();
verifyKeepReplies();

const db = openDatabase(config);
const DAY = 24 * 60 * 60_000;
const mailbox = new Map<string, EmailMessage>();
const mutations: string[] = [];
let failTrash = false;
let failingMessage: string | undefined;
let onDecide: (() => void) | undefined;
const gateway: CleanupMailGateway = {
  async canModify(accountId) {
    if (accountId === 'broken') throw new Error('invalid_grant');
    return accountId !== 'reader';
  },
  async getMessage(_accountId, _email, id) { return mailbox.get(id) ?? null; },
  async getLabels(_accountId, id) { return mailbox.get(id)?.labelIds ?? null; },
  async trash(_accountId, id) {
    if (failTrash) throw Object.assign(new Error('private'), { status: 403 });
    mutations.push(`trash ${id}`);
    mailbox.get(id)!.labelIds = ['TRASH'];
  },
  async untrash(_accountId, id) { mutations.push(`untrash ${id}`); mailbox.get(id)!.labelIds = []; },
  async removeFromInbox(_accountId, id) { mutations.push(`archive ${id}`); mailbox.get(id)!.labelIds = []; },
  async returnToInbox(_accountId, id) { mutations.push(`inbox ${id}`); mailbox.get(id)!.labelIds.push('INBOX'); }
};
const decided: string[] = [];
const decide: CleanupDecider = async (email, rules) => {
  decided.push(email.id);
  onDecide?.();
  if (email.id === failingMessage) throw new Error('invalid answer');
  const rule = rules.find(({ text }) => email.subject.includes(text));
  if (rule) return { disposition: rule.effect, confidence: 1, ruleId: rule.id };
  const disposition = email.id.startsWith('ad') ? 'trash' : email.id.startsWith('order') ? 'archive' : 'keep';
  return { disposition, confidence: 0.9, ruleId: null };
};
const notifier = { platform: 'fake', digestDestination: 'chat', realtimeDestination: 'chat' } as Notifier;
let service = createService();

// Scanning only reads Gmail.
store('ad-1', 2);
store('ad-2', 3);
store('ad-3', 4);
store('order-1', 2);
store('personal-1', 2);
store('ad-new', 0.5);
store('ad-old', 40);
store('ad-starred', 2, { labels: ['INBOX', 'STARRED'] });
store('ad-handled', 2, { labels: [] });
store('ad-reader', 2, { accountId: 'reader' });
await run(service.handleCommand!('cleanup', ''));
let messages = take();
assert.equal(messages.length, 3);
assert.match(messages[0]!.text, /推荐移到回收站 3 封，推荐存档 1 封/);
assert.match(messages[0]!.text, /只有只读权限，已跳过：只读账号/);
assert.match(messages[0]!.text, /暂时无法访问，已跳过：失效账号/);
assert.deepEqual([...decided].sort(), ['ad-1', 'ad-2', 'ad-3', 'order-1', 'personal-1']);
assert.match(messages[1]!.text, /1\. Subject ad-1[\s\S]+2\. Subject ad-2[\s\S]+3\. Subject ad-3/);
assert.match(messages[2]!.text, /推荐存档 · 1 封[\s\S]+Subject order-1/);
assert.deepEqual(mutations, []);

// Selecting is explicit, so a repeated callback does not flip the choice back.
const list = messages[1]!;
const keepTwo = action(list, '2');
click(keepTwo);
const selected = click(keepTwo);
assert.match(selected.text, /2\. \[保留\] Subject ad-2/);
const confirmation = click(action(selected, '下一步：移到回收站 2 封'));
assert.match(confirmation.text, /确认将 2 封邮件移到回收站[\s\S]+2\. Subject ad-2/);
assert.deepEqual(mutations, []);

// The button states a number. If the selection changed elsewhere, ask again.
const apply = action(confirmation, '确认移到回收站 2 封');
click(action(selected, '✅ 2'));
assert.match(click(apply).text, /确认将 3 封邮件/);
assert.deepEqual(mutations, []);
click(keepTwo);

// The owner starred ad-3 in Gmail after the list was sent.
mailbox.get('ad-3')!.labelIds.push('STARRED');
const applying = service.handleCallback!(apply, 'a')!;
const repeated = service.handleCallback!(apply, 'a')!;
assert.match(applying.message.text, /正在处理：移到回收站 2 封/);
applying.run!();
repeated.run!();
await service.idle();
assert.deepEqual(mutations.splice(0), ['trash ad-1']);
messages = take();
assert.equal(messages.length, 1);
assert.match(messages[0]!.text, /移到回收站 1 封，保留 1 封。\n1 封因为已加星/);
assert.match(click(apply).text, /已经处理完成/);
assert.deepEqual(mutations, []);

// Continuing keeps the undo button, and handled mail is not suggested again.
const result = messages[0]!;
const continued = await run(service.handleCallback!(action(result, '继续整理'), 'b'));
const undo = action(continued, '撤销');
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 0 封，推荐存档 1 封/);
assert.equal(messages.length, 2);
assert.match((await run(service.handleCallback!(undo, 'c'))).text, /正在撤销/);
assert.deepEqual(mutations.splice(0), ['untrash ad-1', 'inbox ad-1']);
assert.match(take()[0]!.text, /已将 1 封邮件恢复到收件箱/);
assert.match(click(undo).text, /已经处理完成/);

// Archiving is confirmed separately. An interrupted batch resumes after a restart.
const archive = click(action(messages[1]!, '下一步：存档 1 封'));
service.handleCallback!(action(archive, '确认存档 1 封'), 'd');
service.stop();
service = createService();
service.resume();
await service.idle();
assert.deepEqual(mutations.splice(0), ['archive order-1']);
assert.match(take()[0]!.text, /存档 1 封/);

// A rule replaces earlier judgements and invalidates lists made without it.
store('ad-steam', 2);
store('ad-4', 2);
await run(service.handleCommand!('cleanup', ''));
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 2 封/);
const draft = service.handleCommand!('cleanup_rule', ' steam ')!.message;
assert.match(draft.text, /规则 1：steam[\s\S]+应该如何处理/);
assert.match(service.handleCommand!('cleanup_rules', '')!.message.text, /尚未选择处理方式/);
assert.match(click(action(draft, '保留')).text, /始终保留/);
assert.match(click(action(messages[1]!, '1')).text, /已经失效/);
await run(service.handleCommand!('cleanup', ''));
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 1 封/);
assert.match(messages[1]!.text, /ad-4/);

// Judgements requested before a rule changed are discarded.
store('ad-5', 2);
onDecide = () => {
  onDecide = undefined;
  click('cleanup:effect:1:trash');
};
await run(service.handleCommand!('cleanup', ''));
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 3 封/);
assert.match(messages[1]!.text, /规则 1/);
assert.match(click('cleanup:delete:1').text, /还没有清理规则/);

// A message that cannot be judged does not block the others; a failed change is offered again.
failingMessage = 'ad-5';
await run(service.handleCommand!('cleanup', ''));
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 2 封[\s\S]+1 封邮件检查失败/);
failTrash = true;
await run(service.handleCallback!(action(click(action(messages[1]!, '下一步：移到回收站 2 封')), '确认移到回收站 2 封'), 'e'));
messages = take();
assert.match(messages[0]!.text, /移到回收站 0 封[\s\S]+2 封处理失败/);
assert.doesNotMatch(JSON.stringify(messages[0]!.keyboard), /undo/);
assert.deepEqual(mutations, []);
failTrash = false;
failingMessage = undefined;
await run(service.handleCommand!('cleanup', ''));
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 3 封/);

// Replying to the list selects mail to keep. Other messages are left alone.
const batchId = Number(/confirm:(\d+)/.exec(JSON.stringify(messages[1]!.keyboard))![1]);
db.prepare("update notification_outbox set message_id = '77' where notification_key = ?").run(JSON.stringify(['cleanup-batch', batchId]));
assert.equal(service.handleReply!('保留 1', 78, 1), undefined);
assert.match(service.handleReply!('保留 9', 77, 1)!.message.text, /编号范围是 1 到 3/);
assert.match(service.handleReply!('保留 1 3', 77, 1)!.message.text, /确认将 1 封邮件/);
const keepAll = service.handleReply!('全部保留', 77, 1)!.message;
await run(service.handleCallback!(action(keepAll, '确认全部保留'), 'f'));
assert.match(take()[0]!.text, /移到回收站 0 封，保留 3 封/);
assert.equal(findCleanupBatch(db, batchId)?.status, 'applied');
assert.deepEqual(mutations, []);

// A full list of the longest possible entries still fits in one Telegram message.
for (let index = 0; index < 25; index += 1) store(`ad-long-${index}`, 5, { subject: '长'.repeat(300), from: `${'名'.repeat(100)} <a@example.test>` });
await run(service.handleCommand!('cleanup', ''));
messages = take();
assert.match(messages[0]!.text, /推荐移到回收站 20 封/);
assert.ok(messages[1]!.text.length < 4000 && messages[1]!.text.includes('20. '));
for (const { callback_data: data } of messages[1]!.keyboard!.inline_keyboard.flat() as { callback_data: string }[]) assert.ok(Buffer.byteLength(data) <= 64);
assert.equal(service.handleCallback!('cleanup:unknown:1', 'g'), undefined);
assert.equal(service.handleCallback!('other:1', 'g'), undefined);
db.close();
console.log('cleanup/cleanup.test.ts: all assertions passed');

function createService(): CleanupService {
  return createCleanupService(db, gateway, decide, notifier, {
    accounts: [
      { id: 'primary', displayName: '个人' }, { id: 'reader', displayName: '只读账号' }, { id: 'broken', displayName: '失效账号' }
    ],
    lookbackDays: 30, timezone: 'Australia/Sydney', wakeOutbox() {}
  });
}

async function run(reply: TelegramFeatureReply | undefined): Promise<TelegramMessage> {
  assert.ok(reply);
  reply.run?.();
  await service.idle();
  return reply.message;
}

function click(data: string): TelegramMessage {
  const reply = service.handleCallback!(data, 'click');
  assert.ok(reply);
  return reply.message;
}

function action(message: TelegramMessage, label: string): string {
  const button = (message.keyboard as InlineKeyboardMarkup).inline_keyboard.flat().find(({ text }) => text === label);
  assert.ok(button && 'callback_data' in button, `expected button ${label}`);
  return button.callback_data;
}

function take(): TelegramMessage[] {
  const rows = db.prepare("select id, payload_json as payload from notification_outbox where status = 'pending' order by id").all() as { id: number; payload: string }[];
  db.prepare("update notification_outbox set status = 'sent'").run();
  return rows.map(({ payload }) => JSON.parse(payload) as TelegramMessage);
}

function store(id: string, ageDays: number, extra: { labels?: string[]; accountId?: string; subject?: string; from?: string } = {}): void {
  const date = new Date(Date.now() - ageDays * DAY);
  const accountId = extra.accountId ?? 'primary';
  const email: EmailMessage = {
    id, accountId, accountEmail: 'me@example.test', threadId: id, labelIds: extra.labels ?? ['INBOX'], headers: [],
    subject: extra.subject ?? `Subject ${id}`, from: extra.from ?? 'Shop <shop@example.test>', date, snippet: '', text: 'body', gmailUrl: ''
  };
  mailbox.set(id, email);
  saveMessage(db, email.accountEmail, email);
  saveClassification(db, createDigestRun(db, accountId, email.accountEmail, date), email, {
    category: 'fyi', importance: 1, summary: '', attentionPoints: [], suggestedActions: [], confidence: 1, provider: 'rule'
  }, 'digest_only');
  db.prepare('update message_classifications set created_at = ? where gmail_id = ?').run(date.toISOString(), id);
}

function verifyDecisionRules(): void {
  const rules: CleanupRule[] = [{ id: 1, text: 'a', effect: 'trash' }, { id: 2, text: 'b', effect: 'keep' }];
  const answer = (trash: number, archive: number, first: number, second: number) => ({ answers: {
    disposition: { probabilities: { trash, archive, keep: 1 - trash - archive } }, rule_1: { noul: first }, rule_2: { noul: second }
  } });
  assert.deepEqual(resolveDecision(answer(0.93, 0, 0, 0.97), rules), { disposition: 'keep', confidence: 0.97, ruleId: 2 });
  assert.deepEqual(resolveDecision(answer(0, 0, 0.9, 0), rules), { disposition: 'trash', confidence: 0.9, ruleId: 1 });
  assert.equal(resolveDecision(answer(0, 0, 0.9, 0.6), rules).disposition, 'keep');
  assert.equal(resolveDecision(answer(0.79, 0.2, 0, 0), rules).disposition, 'keep');
  assert.equal(resolveDecision(answer(0.1, 0.85, 0, 0), rules).disposition, 'archive');
  assert.equal(resolveDecision({ prompt_feedback: { block_reason: 'SAFETY' } }, rules).disposition, 'keep');
  assert.throws(() => resolveDecision({ answers: {} }, []), /invalid answer/);
}

async function verifyDeciderRequest(): Promise<void> {
  const requests: { url: string; init: RequestInit }[] = [];
  const statuses = [503, 200];
  const request = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    const status = statuses.shift() ?? 400;
    return new Response(status === 200 ? JSON.stringify({ answers: {
      disposition: { probabilities: { trash: 0.95, archive: 0.03, keep: 0.02 } }, rule_4: { noul: 0.1 }
    } }) : 'private email excerpt', { status });
  }) as typeof fetch;
  const decider = createCleanupDecider({ apiKey: 'synthetic', baseUrl: 'https://example.test/v1beta', model: 'gemini-decision-2', lookbackDays: 30 }, request);
  const email = { from: 'a', subject: 'b', date: null, headers: [], text: 'x'.repeat(9000), snippet: '' } as unknown as EmailMessage;
  assert.equal((await decider(email, [{ id: 4, text: 'never Steam', effect: 'keep' }])).disposition, 'trash');
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.url, 'https://example.test/v1beta/decisions');
  const body = JSON.parse(String(requests[1]!.init.body)) as { input: string; questions: Record<string, { instructions: string }> };
  assert.deepEqual(Object.keys(body.questions), ['disposition', 'rule_4']);
  assert.match(body.questions.rule_4!.instructions, /never Steam/);
  assert.ok(body.input.length < 6200);
  await assert.rejects(decider(email, []), { message: 'Decisions API returned HTTP 400' });
  assert.equal(requests.length, 3);
}

function verifyKeepReplies(): void {
  assert.deepEqual(parseKeepReply('保留 3 7', 10), [3, 7]);
  assert.deepEqual(parseKeepReply('1、2，5-7', 10), [1, 2, 5, 6, 7]);
  assert.deepEqual(parseKeepReply('全部保留', 3), [1, 2, 3]);
  for (const text of ['', '保留', '删除 3', '不要保留 3', '3 封', '11', '0', '7-5', '保留 3 其他都删']) assert.equal(parseKeepReply(text, 10), null, text);
}
