import type { HedwigDb } from '../db.js';
import type { CleanupMailGateway } from '../gateway/cleanup-mail-gateway.js';
import type { Notifier } from '../notifications/notifier.js';
import { enqueueNotification, findNotificationKey } from '../notifications/outbox-store.js';
import { httpStatus } from '../retry.js';
import type { TelegramFeature, TelegramFeatureReply } from '../telegram/feature.js';
import { telegramMessagePart, type TelegramMessage } from '../telegram/views.js';
import type { GmailAccountConfig } from '../types.js';
import type { CleanupDecider } from './decider.js';
import {
  activeCleanupRules,
  addCleanupRule,
  CLEANUP_BATCH_SIZE,
  confirmCleanupBatch,
  countCleanupSuggestions,
  createCleanupBatch,
  deleteCleanupRule,
  findCleanupBatch,
  finishCleanupBatch,
  finishCleanupItem,
  listCleanupCandidates,
  listCleanupItems,
  listCleanupRules,
  listInterruptedCleanupBatches,
  saveCleanupDecision,
  setCleanupKeep,
  setCleanupRuleEffect,
  startCleanupUndo,
  supersedeOpenBatches,
  type CleanupAction,
  type CleanupBatch,
  type CleanupCandidate,
  type CleanupDisposition,
  type CleanupItem
} from './store.js';
import {
  renderCleanupBatch,
  renderCleanupConfirmation,
  renderCleanupResult,
  renderCleanupRuleChoice,
  renderCleanupRules
} from './views.js';

const CONCURRENCY = 5;
const MAX_SCANNED = 200;
// One message that always fails must not block the rest, but an outage should end the scan.
const MAX_SCAN_FAILURES = 5;
// Leaves new mail, including one-time codes still in use, out of the list.
const MIN_AGE_MS = 24 * 60 * 60_000;
const MAX_RULES = 20;
const MAX_RULE_LENGTH = 300;
const BATCH_KEY = 'cleanup-batch';

type CleanupOptions = {
  accounts: ReadonlyArray<Pick<GmailAccountConfig, 'id' | 'displayName'>>;
  lookbackDays: number;
  timezone: string;
  wakeOutbox(): void;
};

export type CleanupService = Omit<TelegramFeature, 'handleCallback'> & {
  handleCallback(data: string, callbackId: string): TelegramFeatureReply | undefined;
  resume(): void;
  stop(): void;
  // Resolves when no background work is left.
  idle(): Promise<void>;
};

export function createCleanupService(
  db: HedwigDb,
  gateway: CleanupMailGateway,
  decide: CleanupDecider,
  notifier: Notifier,
  options: CleanupOptions
): CleanupService {
  const accountNames = new Map(options.accounts.map(({ id, displayName }) => [id, displayName]));
  const jobs = new Map<string, Promise<void>>();
  let stopped = false;

  function start(name: string, job: () => Promise<void>): void {
    if (stopped || jobs.has(name)) return;
    const running = job()
      // Only the status is logged: a raw error can carry mail content or a token.
      .catch((error: unknown) => console.error(`Cleanup job ${name} failed (${httpStatus(error) ?? 'internal error'})`))
      .finally(() => { jobs.delete(name); });
    jobs.set(name, running);
  }

  function send(key: unknown[], message: TelegramMessage): void {
    enqueueNotification(db, notifier, 'realtime', JSON.stringify(key), [telegramMessagePart(message)]);
  }

  async function scan(): Promise<void> {
    const scanId = Date.now();
    const usable: string[] = [];
    const readOnly: string[] = [];
    const unavailable: string[] = [];
    for (const { id, displayName } of options.accounts) {
      try {
        if (await gateway.canModify(id)) usable.push(id);
        else readOnly.push(displayName);
      } catch {
        unavailable.push(displayName);
      }
    }

    const now = Date.now();
    const window = { after: new Date(now - options.lookbackDays * 24 * 60 * 60_000), before: new Date(now - MIN_AGE_MS) };
    let scanned = 0;
    const failures = new Set<string>();
    let exhausted = false;
    while (!stopped && scanned < MAX_SCANNED && failures.size < MAX_SCAN_FAILURES
      && countCleanupSuggestions(db, 'trash', usable) < CLEANUP_BATCH_SIZE) {
      const candidates = listCleanupCandidates(db, usable, window, CONCURRENCY + failures.size)
        .filter((candidate) => !failures.has(messageKey(candidate))).slice(0, CONCURRENCY);
      if (!candidates.length) {
        exhausted = true;
        break;
      }
      const rules = activeCleanupRules(db);
      const results = await Promise.allSettled(candidates.map((candidate) => judge(candidate, rules)));
      // A rule changed during the request, so these answers are out of date.
      if (JSON.stringify(activeCleanupRules(db)) !== JSON.stringify(rules)) continue;
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') {
          saveCleanupDecision(db, candidates[index]!, result.value);
          scanned += 1;
        } else {
          console.warn(`Cleanup could not check a message (${httpStatus(result.reason) ?? 'internal error'})`);
          failures.add(messageKey(candidates[index]!));
        }
      }
    }
    if (stopped) return;

    db.transaction(() => {
      supersedeOpenBatches(db);
      const batches = (['trash', 'archive'] as const).flatMap((action) => {
        const id = createCleanupBatch(db, action, usable);
        return id === undefined ? [] : [{ id, size: listCleanupItems(db, id).length, action }];
      });
      const found = (action: CleanupAction): number => batches.find((batch) => batch.action === action)?.size ?? 0;
      send(['cleanup-scan', scanId], { text: [
        `新检查了 ${scanned} 封邮件。推荐移到回收站 ${found('trash')} 封，推荐存档 ${found('archive')} 封。`,
        failures.size ? `${failures.size} 封邮件检查失败，下次运行 /cleanup 时会重新检查。` : '',
        !exhausted && scanned >= MAX_SCANNED ? '还有邮件没有检查，可以再次运行 /cleanup。' : '',
        readOnly.length ? `以下账号只有只读权限，已跳过：${readOnly.join('、')}。重新授权后才能清理。` : '',
        unavailable.length ? `以下账号暂时无法访问，已跳过：${unavailable.join('、')}。` : ''
      ].filter(Boolean).join('\n') });
      for (const { id } of batches) {
        send([BATCH_KEY, id], renderBatch(findCleanupBatch(db, id)!));
      }
    }).immediate();
    options.wakeOutbox();
  }

  async function judge(
    candidate: CleanupCandidate,
    rules: Parameters<CleanupDecider>[1]
  ): Promise<{ disposition: CleanupDisposition; confidence: number; ruleId: number | null }> {
    const keep = { disposition: 'keep' as const, confidence: 1, ruleId: null };
    const email = await gateway.getMessage(candidate.accountId, candidate.account, candidate.gmailId);
    if (!email || !isCleanable(email.labelIds)) return keep;
    return decide(email, rules);
  }

  async function runBatch(id: number): Promise<void> {
    const batch = findCleanupBatch(db, id);
    if (batch?.status !== 'applying' && batch?.status !== 'undoing') return;
    const undo = batch.status === 'undoing';
    const items = listCleanupItems(db, id).filter(({ status }) => status === (undo ? 'done' : 'pending'));
    for (let offset = 0; offset < items.length; offset += CONCURRENCY) {
      // Unfinished items stay recorded and resume after a restart.
      if (stopped) return;
      await Promise.all(items.slice(offset, offset + CONCURRENCY).map(async (item) => {
        try {
          const status = undo ? await restore(batch.action, item) : await apply(batch.action, item);
          finishCleanupItem(db, id, item, status);
        } catch (error) {
          finishCleanupItem(db, id, item, undo ? 'undo_failed' : 'failed', String(httpStatus(error) ?? 'internal error'));
        }
      }));
    }
    db.transaction(() => {
      finishCleanupBatch(db, id, undo ? 'undone' : 'applied');
      send([undo ? 'cleanup-undo' : 'cleanup-result', id], renderCleanupResult(findCleanupBatch(db, id)!, listCleanupItems(db, id)));
    }).immediate();
    options.wakeOutbox();
  }

  async function apply(action: CleanupAction, { accountId, gmailId }: CleanupItem): Promise<'done' | 'skipped'> {
    // The owner may have changed the message since the list was created.
    const labels = await gateway.getLabels(accountId, gmailId);
    if (!labels) return 'skipped';
    if (action === 'trash' && labels.includes('TRASH')) return 'done';
    if (action === 'archive' && !labels.includes('INBOX') && !labels.includes('TRASH')) return 'done';
    if (!isCleanable(labels)) return 'skipped';
    if (action === 'trash') await gateway.trash(accountId, gmailId);
    else await gateway.removeFromInbox(accountId, gmailId);
    return 'done';
  }

  async function restore(action: CleanupAction, { accountId, gmailId }: CleanupItem): Promise<'undone'> {
    if (action === 'trash') await gateway.untrash(accountId, gmailId);
    // Removing TRASH does not put the message back in the Inbox.
    await gateway.returnToInbox(accountId, gmailId);
    return 'undone';
  }

  function renderBatch(batch: CleanupBatch): TelegramMessage {
    return renderCleanupBatch(batch, listCleanupItems(db, batch.id), accountNames, options.timezone);
  }

  function runBatchInBackground(id: number): () => void {
    return () => start(`batch ${id}`, () => runBatch(id));
  }

  function scanReply(): TelegramFeatureReply {
    const busy = jobs.has('scan');
    return {
      message: { text: busy ? '正在检查邮件，请稍候。' : '开始检查邮件，通常需要不到一分钟。' },
      run: busy ? undefined : () => start('scan', scan)
    };
  }

  return {
    handleCommand(command, args) {
      if (command === 'cleanup') return scanReply();
      if (command === 'cleanup_rules') return { message: renderCleanupRules(listCleanupRules(db)) };
      if (command !== 'cleanup_rule') return undefined;
      const text = args.trim().replace(/\s+/g, ' ');
      if (!text) return { message: { text: '请在指令后写出规则，例如 /cleanup_rule 不要删除 Steam 的邮件' } };
      if (text.length > MAX_RULE_LENGTH) return { message: { text: `规则不能超过 ${MAX_RULE_LENGTH} 个字符。` } };
      if (listCleanupRules(db).length >= MAX_RULES) return { message: { text: `最多只能有 ${MAX_RULES} 条规则，请先用 /cleanup_rules 删除不需要的规则。` } };
      return { message: renderCleanupRuleChoice({ id: addCleanupRule(db, text), text, effect: null }) };
    },

    handleCallback(data) {
      const match = /^cleanup:([a-z]+)(?::(\d+))?(?::(\w+))?$/.exec(data);
      if (!match) return undefined;
      const [, action, rawId, value] = match;
      const id = Number(rawId);
      if (!Number.isSafeInteger(id)) return undefined;

      if (action === 'rule' || action === 'effect' || action === 'delete') {
        if (action === 'delete') {
          deleteCleanupRule(db, id);
          return { message: renderCleanupRules(listCleanupRules(db)) };
        }
        const rule = action === 'rule' ? listCleanupRules(db).find((entry) => entry.id === id)
          : isDisposition(value) ? setCleanupRuleEffect(db, id, value) : undefined;
        return rule && { message: renderCleanupRuleChoice(rule) };
      }

      if (action === 'apply') {
        // The selection may have changed in another message since this button was shown.
        const moving = listCleanupItems(db, id).filter(({ keep }) => !keep).length;
        if (moving === Number(value)) confirmCleanupBatch(db, id);
      }
      else if (action === 'undo') startCleanupUndo(db, id);
      else if (action === 'keep' || action === 'move') setCleanupKeep(db, id, [Number(value)], action === 'keep');
      else if (action !== 'confirm' && action !== 'list' && action !== 'scan') return undefined;

      const batch = findCleanupBatch(db, id);
      if (!batch) return undefined;
      if (action === 'scan') {
        return { message: renderCleanupResult(batch, listCleanupItems(db, id), true), run: scanReply().run };
      }
      if ((action === 'confirm' || action === 'apply') && batch.status === 'open') return { message: renderCleanupConfirmation(batch, listCleanupItems(db, id)) };
      const running = batch.status === 'applying' || batch.status === 'undoing';
      return { message: renderBatch(batch), run: running ? runBatchInBackground(id) : undefined };
    },

    handleReply(text, repliedMessageId) {
      if (repliedMessageId === undefined) return undefined;
      const key = findNotificationKey(db, notifier, 'realtime', String(repliedMessageId));
      const id = key && batchIdFromKey(key);
      if (!id) return undefined;
      const batch = findCleanupBatch(db, id);
      if (!batch) return undefined;
      if (batch.status !== 'open') return { message: renderBatch(batch) };
      const items = listCleanupItems(db, id);
      const positions = parseKeepReply(text, items.length);
      if (!positions) {
        return { message: { text: `请回复要保留的编号，例如“保留 3 7”、“保留 3-5”或“全部保留”。编号范围是 1 到 ${items.length}。` } };
      }
      setCleanupKeep(db, id, positions, true);
      return { message: renderCleanupConfirmation(batch, listCleanupItems(db, id)) };
    },

    resume() {
      for (const id of listInterruptedCleanupBatches(db)) runBatchInBackground(id)();
    },
    stop() { stopped = true; },
    async idle() {
      while (jobs.size) await Promise.all(jobs.values());
    }
  };
}

// Null means that the text is not a valid selection. Nothing is guessed,
// because an unrecognized number would be moved instead of kept.
export function parseKeepReply(text: string, size: number): number[] | null {
  const body = text.trim();
  const all = Array.from({ length: size }, (_, index) => index + 1);
  if (/^(?:全部保留|保留全部|都保留)[。.!！]?$/.test(body)) return all;
  const list = body.replace(/^保留/, '').replace(/[。.!！]$/, '').trim();
  if (!/^\d+(?:\s*[-–~到]\s*\d+)?(?:(?:\s*[,，、和]\s*|\s+)\d+(?:\s*[-–~到]\s*\d+)?)*$/.test(list)) return null;
  const positions = new Set<number>();
  for (const [, from, to] of list.matchAll(/(\d+)(?:\s*[-–~到]\s*(\d+))?/g)) {
    const first = Number(from);
    const last = to === undefined ? first : Number(to);
    if (first < 1 || last > size || first > last) return null;
    for (let position = first; position <= last; position += 1) positions.add(position);
  }
  return [...positions];
}

function isCleanable(labels: string[]): boolean {
  return labels.includes('INBOX') && !labels.includes('STARRED') && !labels.includes('TRASH') && !labels.includes('SPAM');
}

function messageKey({ accountId, gmailId }: CleanupCandidate): string {
  return `${accountId}:${gmailId}`;
}

function isDisposition(value: string | undefined): value is CleanupDisposition {
  return value === 'keep' || value === 'trash' || value === 'archive';
}

function batchIdFromKey(key: string): number | undefined {
  if (!key.startsWith('[')) return undefined;
  const [kind, id] = JSON.parse(key) as unknown[];
  return kind === BATCH_KEY && typeof id === 'number' ? id : undefined;
}
