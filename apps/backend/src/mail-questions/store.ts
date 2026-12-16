import type { HedwigDb } from '../db.js';

export type MailQuestion = {
  id: number;
  mailId: string;
  parentId: number | null;
  question: string;
  status: 'pending' | 'answered' | 'failed';
  attempt: number;
  answer: string | null;
  suggestions: string[];
};

// Questions and answers can quote mail, so they expire like other cached content.
const RETENTION_MS = 30 * 24 * 60 * 60_000;

export function migrateMailQuestionStore(db: HedwigDb): void {
  db.exec(`
    create table if not exists mail_questions (
      id integer primary key autoincrement,
      -- The Telegram callback or update that asked, so a replay is not answered twice.
      request_key text not null unique,
      mail_id text not null,
      parent_id integer references mail_questions(id) on delete set null,
      question text not null,
      status text not null default 'pending' check (status in ('pending', 'answered', 'failed')),
      attempt integer not null default 1,
      answer text,
      suggestions_json text not null default '[]',
      created_at integer not null
    );
  `);
  db.prepare('delete from mail_questions where created_at < ?').run(Date.now() - RETENTION_MS);
}

export function askMailQuestion(
  db: HedwigDb,
  requestKey: string,
  entry: { mailId: string; question: string; parentId: number | null }
): number {
  db.prepare(`
    insert into mail_questions (request_key, mail_id, parent_id, question, created_at) values (?, ?, ?, ?, ?)
    on conflict(request_key) do nothing
  `).run(requestKey, entry.mailId, entry.parentId, entry.question, Date.now());
  return (db.prepare('select id from mail_questions where request_key = ?').get(requestKey) as { id: number }).id;
}

export function findMailQuestion(db: HedwigDb, id: number): MailQuestion | undefined {
  const row = db.prepare(`
    select id, mail_id as mailId, parent_id as parentId, question, status, attempt, answer, suggestions_json as suggestionsJson
    from mail_questions where id = ?
  `).get(id) as (Omit<MailQuestion, 'suggestions'> & { suggestionsJson: string }) | undefined;
  if (!row) return undefined;
  const { suggestionsJson, ...question } = row;
  return { ...question, suggestions: JSON.parse(suggestionsJson) as string[] };
}

export function listPendingMailQuestions(db: HedwigDb): number[] {
  return (db.prepare("select id from mail_questions where status = 'pending' order by id").all() as { id: number }[]).map(({ id }) => id);
}

export function saveMailAnswer(db: HedwigDb, id: number, answer: string, suggestions: string[]): void {
  db.prepare("update mail_questions set status = 'answered', answer = ?, suggestions_json = ? where id = ?")
    .run(answer, JSON.stringify(suggestions), id);
}

export function failMailQuestion(db: HedwigDb, id: number): void {
  db.prepare("update mail_questions set status = 'failed' where id = ?").run(id);
}

export function retryMailQuestion(db: HedwigDb, id: number): boolean {
  return db.prepare("update mail_questions set status = 'pending', attempt = attempt + 1 where id = ? and status = 'failed'").run(id).changes > 0;
}
