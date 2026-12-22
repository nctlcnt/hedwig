import type { HedwigDb } from '../db.js';

export type CleanupAction = 'trash' | 'archive';
export type CleanupDisposition = CleanupAction | 'keep';
export type CleanupRule = { id: number; text: string; effect: CleanupDisposition };
export type DraftCleanupRule = Omit<CleanupRule, 'effect'> & { effect: CleanupDisposition | null };
export type CleanupCandidate = { accountId: string; account: string; gmailId: string };
export type CleanupBatchStatus = 'open' | 'superseded' | 'applying' | 'applied' | 'undoing' | 'undone';
export type CleanupBatch = { id: number; action: CleanupAction; status: CleanupBatchStatus };
export type CleanupItemStatus = 'pending' | 'kept' | 'done' | 'skipped' | 'failed' | 'undone' | 'undo_failed';
export type CleanupItem = {
  position: number;
  accountId: string;
  gmailId: string;
  keep: number;
  status: CleanupItemStatus;
  ruleId: number | null;
  subject: string;
  sender: string;
  messageDate: string | null;
};

export const CLEANUP_BATCH_SIZE = 20;

export function migrateCleanupStore(db: HedwigDb): void {
  db.exec(`
    create table if not exists cleanup_rules (
      id integer primary key autoincrement,
      text text not null,
      effect text check (effect in ('keep', 'trash', 'archive')),
      created_at text not null
    );

    -- One judgement per message. A null outcome means the owner has not acted on it.
    create table if not exists cleanup_decisions (
      account_id text not null,
      gmail_id text not null,
      disposition text not null check (disposition in ('keep', 'trash', 'archive')),
      confidence real not null,
      rule_id integer,
      outcome text check (outcome in ('kept', 'done', 'skipped', 'undone')),
      decided_at text not null,
      primary key (account_id, gmail_id)
    );

    create table if not exists cleanup_batches (
      id integer primary key autoincrement,
      action text not null check (action in ('trash', 'archive')),
      status text not null default 'open'
        check (status in ('open', 'superseded', 'applying', 'applied', 'undoing', 'undone')),
      created_at text not null,
      confirmed_at text,
      finished_at text
    );

    -- Also the audit record of every confirmed Gmail change.
    create table if not exists cleanup_items (
      batch_id integer not null references cleanup_batches(id) on delete cascade,
      position integer not null,
      account_id text not null,
      gmail_id text not null,
      keep integer not null default 0,
      status text not null default 'pending'
        check (status in ('pending', 'kept', 'done', 'skipped', 'failed', 'undone', 'undo_failed')),
      error text,
      updated_at text not null,
      primary key (batch_id, position),
      unique (batch_id, account_id, gmail_id)
    );
  `);
}

export function addCleanupRule(db: HedwigDb, text: string): number {
  return Number(db.prepare('insert into cleanup_rules (text, created_at) values (?, ?)')
    .run(text, new Date().toISOString()).lastInsertRowid);
}

export function listCleanupRules(db: HedwigDb): DraftCleanupRule[] {
  return db.prepare('select id, text, effect from cleanup_rules order by id').all() as DraftCleanupRule[];
}

export function activeCleanupRules(db: HedwigDb): CleanupRule[] {
  return listCleanupRules(db).filter((rule): rule is CleanupRule => rule.effect !== null);
}

// Changing a rule invalidates every judgement the owner has not acted on yet.
export function setCleanupRuleEffect(db: HedwigDb, id: number, effect: CleanupDisposition): DraftCleanupRule | undefined {
  return db.transaction(() => {
    const { changes } = db.prepare('update cleanup_rules set effect = ? where id = ? and effect is not ?').run(effect, id, effect);
    if (changes) discardOpenDecisions(db);
    return listCleanupRules(db).find((rule) => rule.id === id);
  }).immediate();
}

export function deleteCleanupRule(db: HedwigDb, id: number): void {
  db.transaction(() => {
    const row = db.prepare('delete from cleanup_rules where id = ? returning effect').get(id) as { effect: string | null } | undefined;
    if (row?.effect) discardOpenDecisions(db);
  }).immediate();
}

function discardOpenDecisions(db: HedwigDb): void {
  supersedeOpenBatches(db);
  db.prepare(`
    delete from cleanup_decisions where outcome is null and not exists (
      select 1 from cleanup_items i join cleanup_batches b on b.id = i.batch_id
      where b.status = 'applying' and i.account_id = cleanup_decisions.account_id and i.gmail_id = cleanup_decisions.gmail_id
    )
  `).run();
}

export function listCleanupCandidates(
  db: HedwigDb,
  accountIds: string[],
  window: { after: Date; before: Date },
  limit: number
): CleanupCandidate[] {
  return db.prepare(`
    select m.account_id as accountId, m.account, m.gmail_id as gmailId
    from messages m
    join message_classifications c on c.account_id = m.account_id and c.gmail_id = m.gmail_id
    left join cleanup_decisions d on d.account_id = m.account_id and d.gmail_id = m.gmail_id
    where d.gmail_id is null
      and m.account_id in (select value from json_each(?))
      and c.created_at >= ? and c.created_at < ?
    order by c.created_at desc, c.id desc
    limit ?
  `).all(JSON.stringify(accountIds), window.after.toISOString(), window.before.toISOString(), limit) as CleanupCandidate[];
}

export function saveCleanupDecision(
  db: HedwigDb,
  message: Pick<CleanupCandidate, 'accountId' | 'gmailId'>,
  decision: { disposition: CleanupDisposition; confidence: number; ruleId: number | null }
): void {
  db.prepare(`
    insert into cleanup_decisions (account_id, gmail_id, disposition, confidence, rule_id, decided_at)
    values (?, ?, ?, ?, ?, ?)
    on conflict(account_id, gmail_id) do nothing
  `).run(message.accountId, message.gmailId, decision.disposition, decision.confidence, decision.ruleId, new Date().toISOString());
}

const SUGGESTED = `
  from cleanup_decisions d
  join messages m on m.account_id = d.account_id and m.gmail_id = d.gmail_id
  where d.disposition = ? and d.outcome is null and d.account_id in (select value from json_each(?))
    and not exists (
      select 1 from cleanup_items i join cleanup_batches b on b.id = i.batch_id
      where b.status = 'applying' and i.account_id = d.account_id and i.gmail_id = d.gmail_id
    )
`;

export function countCleanupSuggestions(db: HedwigDb, action: CleanupAction, accountIds: string[]): number {
  return (db.prepare(`select count(*) as count ${SUGGESTED}`).get(action, JSON.stringify(accountIds)) as { count: number }).count;
}

export function supersedeOpenBatches(db: HedwigDb): void {
  db.prepare("update cleanup_batches set status = 'superseded' where status = 'open'").run();
}

export function createCleanupBatch(db: HedwigDb, action: CleanupAction, accountIds: string[]): number | undefined {
  const rows = db.prepare(`
    select d.account_id as accountId, d.gmail_id as gmailId ${SUGGESTED}
    order by m.message_date desc, m.gmail_id limit ${CLEANUP_BATCH_SIZE}
  `).all(action, JSON.stringify(accountIds)) as { accountId: string; gmailId: string }[];
  if (!rows.length) return undefined;
  const now = new Date().toISOString();
  const id = Number(db.prepare('insert into cleanup_batches (action, created_at) values (?, ?)').run(action, now).lastInsertRowid);
  const insert = db.prepare('insert into cleanup_items (batch_id, position, account_id, gmail_id, updated_at) values (?, ?, ?, ?, ?)');
  rows.forEach((row, index) => insert.run(id, index + 1, row.accountId, row.gmailId, now));
  return id;
}

export function findCleanupBatch(db: HedwigDb, id: number): CleanupBatch | undefined {
  return db.prepare('select id, action, status from cleanup_batches where id = ?').get(id) as CleanupBatch | undefined;
}

export function listCleanupItems(db: HedwigDb, batchId: number): CleanupItem[] {
  return db.prepare(`
    select i.position, i.account_id as accountId, i.gmail_id as gmailId, i.keep, i.status,
      d.rule_id as ruleId, m.subject, m.sender, m.message_date as messageDate
    from cleanup_items i
    join messages m on m.account_id = i.account_id and m.gmail_id = i.gmail_id
    left join cleanup_decisions d on d.account_id = i.account_id and d.gmail_id = i.gmail_id
    where i.batch_id = ? order by i.position
  `).all(batchId) as CleanupItem[];
}

export function setCleanupKeep(db: HedwigDb, batchId: number, positions: number[], keep: boolean): void {
  db.prepare(`
    update cleanup_items set keep = ?
    where batch_id = ? and position in (select value from json_each(?))
      and exists (select 1 from cleanup_batches where id = batch_id and status = 'open')
  `).run(Number(keep), batchId, JSON.stringify(positions));
}

// Returns false when the batch was already confirmed or replaced, so a
// repeated tap cannot start the same work twice.
export function confirmCleanupBatch(db: HedwigDb, batchId: number): boolean {
  return db.transaction(() => {
    const now = new Date().toISOString();
    const { changes } = db.prepare(`
      update cleanup_batches set status = 'applying', confirmed_at = ? where id = ? and status = 'open'
    `).run(now, batchId);
    if (!changes) return false;
    for (const item of listCleanupItems(db, batchId)) {
      if (item.keep) finishCleanupItem(db, batchId, item, 'kept');
    }
    return true;
  }).immediate();
}

export function startCleanupUndo(db: HedwigDb, batchId: number): boolean {
  return db.prepare("update cleanup_batches set status = 'undoing' where id = ? and status = 'applied'").run(batchId).changes > 0;
}

export function finishCleanupItem(
  db: HedwigDb,
  batchId: number,
  item: Pick<CleanupItem, 'position' | 'accountId' | 'gmailId'>,
  status: Exclude<CleanupItemStatus, 'pending'>,
  error: string | null = null
): void {
  db.transaction(() => {
    const now = new Date().toISOString();
    db.prepare('update cleanup_items set status = ?, error = ?, updated_at = ? where batch_id = ? and position = ?')
      .run(status, error, now, batchId, item.position);
    // A failed item keeps its open judgement and is suggested again later.
    if (status === 'failed' || status === 'undo_failed') return;
    db.prepare('update cleanup_decisions set outcome = ? where account_id = ? and gmail_id = ?')
      .run(status, item.accountId, item.gmailId);
  }).immediate();
}

export function finishCleanupBatch(db: HedwigDb, batchId: number, status: 'applied' | 'undone'): void {
  db.prepare('update cleanup_batches set status = ?, finished_at = ? where id = ?').run(status, new Date().toISOString(), batchId);
}

export function listInterruptedCleanupBatches(db: HedwigDb): number[] {
  return (db.prepare("select id from cleanup_batches where status in ('applying', 'undoing') order by id").all() as { id: number }[])
    .map(({ id }) => id);
}
