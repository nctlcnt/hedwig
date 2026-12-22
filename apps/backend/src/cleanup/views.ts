import type { InlineKeyboardButton } from 'grammy/types';
import { DateTime } from 'luxon';
import { limitTelegramText, type TelegramMessage } from '../telegram/views.js';
import type { CleanupAction, CleanupBatch, CleanupDisposition, CleanupItem, DraftCleanupRule } from './store.js';

const ACTION_LABELS: Record<CleanupAction, string> = { trash: '移到回收站', archive: '存档' };
const EFFECT_LABELS: Record<CleanupDisposition, string> = { keep: '保留', ...ACTION_LABELS };
const NUMBERS_PER_ROW = 5;

export type CleanupAccountNames = ReadonlyMap<string, string>;

export function renderCleanupBatch(batch: CleanupBatch, items: CleanupItem[], accounts: CleanupAccountNames, timezone: string): TelegramMessage {
  const action = ACTION_LABELS[batch.action];
  switch (batch.status) {
    case 'superseded':
      return { text: '这份列表已经失效，没有修改任何邮件。请使用最新的列表，或再次运行 /cleanup。' };
    case 'applying':
      return { text: `正在处理：${action} ${items.filter(({ keep }) => !keep).length} 封邮件。完成后会发送结果。` };
    case 'undoing':
      return { text: '正在撤销。完成后会发送结果。' };
    case 'applied':
    case 'undone':
      return { text: '这一批已经处理完成，请查看结果消息。' };
    case 'open':
      break;
  }
  const buttons = items.map(({ position, keep }) => button(keep ? `✅ ${position}` : String(position), `${keep ? 'move' : 'keep'}:${batch.id}:${position}`));
  const rows: InlineKeyboardButton[][] = [];
  for (let start = 0; start < buttons.length; start += NUMBERS_PER_ROW) rows.push(buttons.slice(start, start + NUMBERS_PER_ROW));
  const moving = items.filter(({ keep }) => !keep).length;
  rows.push([button(moving ? `下一步：${action} ${moving} 封` : '下一步：全部保留', `confirm:${batch.id}`)]);
  return {
    text: [
      `推荐${action} · ${items.length} 封\n点击编号可以选择保留，也可以回复这条消息，例如“保留 3 7”。`,
      ...items.map((item) => itemText(item, accounts, timezone))
    ].join('\n\n'),
    keyboard: { inline_keyboard: rows }
  };
}

export function renderCleanupConfirmation(batch: CleanupBatch, items: CleanupItem[]): TelegramMessage {
  const kept = items.filter(({ keep }) => keep);
  const moving = items.length - kept.length;
  const action = ACTION_LABELS[batch.action];
  return {
    text: [
      moving ? `确认将 ${moving} 封邮件${action}？` : '确认保留这一批的全部邮件？',
      kept.length ? `保留 ${kept.length} 封，之后不再推荐：\n${kept.map(({ position, subject }) => `${position}. ${limitTelegramText(subject, 80)}`).join('\n')}` : '没有选择要保留的邮件。'
    ].join('\n\n'),
    keyboard: { inline_keyboard: [
      [button(moving ? `确认${action} ${moving} 封` : '确认全部保留', `apply:${batch.id}:${moving}`)],
      [button('返回修改', `list:${batch.id}`)]
    ] }
  };
}

export function renderCleanupResult(batch: CleanupBatch, items: CleanupItem[], continued = false): TelegramMessage {
  const count = (status: CleanupItem['status']): number => items.filter((item) => item.status === status).length;
  // Continuing keeps this message, because it holds the undo button.
  const next = continued ? [] : [button('继续整理', `scan:${batch.id}`)];
  const note = continued ? '已开始检查下一批邮件。' : '';
  if (batch.status === 'undone') {
    const failed = count('undo_failed');
    return {
      text: [
        `已将 ${count('undone')} 封邮件恢复到收件箱，之后不再推荐。`,
        failed ? `${failed} 封恢复失败，请在 Gmail 中手动恢复。` : '',
        note
      ].filter(Boolean).join('\n'),
      keyboard: { inline_keyboard: [next] }
    };
  }
  const done = count('done');
  const skipped = count('skipped');
  const failed = count('failed');
  return {
    text: [
      `${ACTION_LABELS[batch.action]} ${done} 封，保留 ${count('kept')} 封。`,
      skipped ? `${skipped} 封因为已加星、已移动或已删除而跳过。` : '',
      failed ? `${failed} 封处理失败，之后会再次推荐。` : '',
      done && batch.action === 'trash' ? 'Gmail 会在大约 30 天后永久删除回收站中的邮件。' : '',
      note
    ].filter(Boolean).join('\n'),
    keyboard: { inline_keyboard: [[...(done ? [button('撤销', `undo:${batch.id}`)] : []), ...next]] }
  };
}

export function renderCleanupRuleChoice(rule: DraftCleanupRule): TelegramMessage {
  const lines = [`规则 ${rule.id}：${rule.text}`];
  lines.push(rule.effect ? `匹配的邮件会${rule.effect === 'keep' ? '始终保留' : `推荐${EFFECT_LABELS[rule.effect]}`}。再次运行 /cleanup 后生效。` : '匹配这条规则的邮件应该如何处理？');
  return {
    text: lines.join('\n\n'),
    keyboard: { inline_keyboard: [
      (['keep', 'trash', 'archive'] as const).map((effect) => button(`${rule.effect === effect ? '✅ ' : ''}${EFFECT_LABELS[effect]}`, `effect:${rule.id}:${effect}`)),
      [button('删除规则', `delete:${rule.id}`)]
    ] }
  };
}

export function renderCleanupRules(rules: DraftCleanupRule[]): TelegramMessage {
  const usage = '添加规则：/cleanup_rule 不要删除 Steam 的邮件';
  if (!rules.length) return { text: `还没有清理规则。\n${usage}` };
  return {
    text: limitTelegramText([
      '清理规则（点击编号可以修改或删除）',
      ...rules.map(({ id, text, effect }) => `${id}. [${effect ? EFFECT_LABELS[effect] : '尚未选择处理方式，不生效'}] ${limitTelegramText(text, 150)}`),
      usage
    ].join('\n\n'), 4000),
    keyboard: { inline_keyboard: Array.from({ length: Math.ceil(rules.length / NUMBERS_PER_ROW) }, (_, row) => rules
      .slice(row * NUMBERS_PER_ROW, (row + 1) * NUMBERS_PER_ROW)
      .map(({ id }) => button(String(id), `rule:${id}`))) }
  };
}

function itemText(item: CleanupItem, accounts: CleanupAccountNames, timezone: string): string {
  const date = item.messageDate ? DateTime.fromISO(item.messageDate).setZone(timezone).toFormat('MM-dd') : '';
  const sender = item.sender.replace(/\s*<[^>]*>\s*$/, '').replaceAll('"', '') || item.sender;
  return [
    `${item.position}. ${item.keep ? '[保留] ' : ''}${limitTelegramText(item.subject || '无标题', 90)}`,
    [limitTelegramText(sender, 40), limitTelegramText(accounts.get(item.accountId) ?? item.accountId, 20), date,
      item.ruleId === null ? '' : `规则 ${item.ruleId}`].filter(Boolean).join(' · ')
  ].join('\n');
}

function button(text: string, action: string): InlineKeyboardButton.CallbackButton {
  return { text, callback_data: `cleanup:${action}` };
}
