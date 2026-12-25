import Database from 'better-sqlite3';
import type { AccountType, Address, AttachmentInfo, Folder, RemoteMessage, Role, Sink } from './providers/types.js';

export interface Account {
  id: string; type: AccountType; email: string; cursor: string | null;
  status: 'ok' | 'error' | 'sign_in'; error: string | null; synced_at: number | null;
}
export interface Message {
  id: string; accountId: string; threadId: string; folderId: string; tags: string[];
  from: Address; to: Address[]; cc: Address[]; subject: string; text: string; html: string | null;
  date: number; unread: boolean; starred: boolean; messageId: string; references: string; attachments: AttachmentInfo[];
}
export interface MailContent {
  accountId: string; to: string[]; cc: string[]; bcc: string[]; subject: string; body: string;
  /** The message this answers, and the message whose text and files are forwarded. */
  replyTo: string | null; forwardOf: string | null;
  files: { name: string; type: string; data: string }[];
}
export type OutboxStatus = 'waiting' | 'sending' | 'sent' | 'failed' | 'uncertain' | 'cancelled';
export interface OutboxItem { id: string; draftId: string | null; mail: MailContent; status: OutboxStatus; error: string | null; created: number; updated: number }

export interface SearchFilter {
  query?: string; accountId?: string; folderId?: string; role?: Role; tag?: string; unread?: boolean; starred?: boolean;
  from?: string; to?: string; after?: number; before?: number; hasAttachment?: boolean; limit?: number; offset?: number; threads?: boolean;
}

interface Row {
  id: string; account_id: string; thread_id: string; folder_id: string; from_name: string; from_addr: string; to_json: string; cc_json: string;
  subject: string; text: string; html: string | null; date: number; unread: number; starred: number; message_id: string; refs: string; files_json: string; tags: string | null;
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;
const TAGS = `(SELECT json_group_array(tag) FROM message_tags t WHERE t.message_id = m.id) AS tags`;

export class Store {
  readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, type TEXT NOT NULL, email TEXT NOT NULL, cursor TEXT,
        status TEXT NOT NULL DEFAULT 'ok', error TEXT, synced_at INTEGER, UNIQUE (type, email));
      CREATE TABLE IF NOT EXISTS folders (account_id TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT,
        PRIMARY KEY (account_id, id));
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts ON DELETE CASCADE,
        thread_id TEXT NOT NULL, folder_id TEXT NOT NULL, from_name TEXT NOT NULL, from_addr TEXT NOT NULL, to_json TEXT NOT NULL, cc_json TEXT NOT NULL,
        subject TEXT NOT NULL, text TEXT NOT NULL, html TEXT, date INTEGER NOT NULL, unread INTEGER NOT NULL, starred INTEGER NOT NULL,
        message_id TEXT NOT NULL, refs TEXT NOT NULL, files_json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_folder ON messages (account_id, folder_id, date);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages (account_id, thread_id);
      CREATE INDEX IF NOT EXISTS messages_date ON messages (date);
      CREATE TABLE IF NOT EXISTS tags (name TEXT PRIMARY KEY, color INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS message_tags (message_id TEXT NOT NULL REFERENCES messages ON DELETE CASCADE, tag TEXT NOT NULL,
        PRIMARY KEY (message_id, tag));
      CREATE INDEX IF NOT EXISTS message_tags_tag ON message_tags (tag);
      CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, mail TEXT NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, draft_id TEXT, mail TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
        created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS log (at INTEGER NOT NULL, via TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
    `);
    // A send that was cut off by a restart may have gone out. Never repeat it unasked.
    this.db.prepare(`UPDATE outbox SET status = 'uncertain', error = 'The app stopped while sending' WHERE status = 'sending'`).run();
  }

  accounts(): Account[] { return this.db.prepare('SELECT * FROM accounts ORDER BY rowid').all() as Account[]; }
  account(id: string): Account | undefined { return this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as Account | undefined; }
  addAccount(id: string, type: AccountType, email: string): string {
    this.db.prepare(`INSERT INTO accounts (id, type, email) VALUES (?, ?, ?)
      ON CONFLICT (type, email) DO UPDATE SET status = 'ok', error = NULL`).run(id, type, email);
    return (this.db.prepare('SELECT id FROM accounts WHERE type = ? AND email = ?').get(type, email) as { id: string }).id;
  }
  setAccount(id: string, status: Account['status'], error: string | null, cursor?: string): void {
    this.db.prepare(`UPDATE accounts SET status = ?, error = ?, cursor = COALESCE(?, cursor),
      synced_at = CASE WHEN ? = 'ok' THEN ? ELSE synced_at END WHERE id = ?`).run(status, error, cursor ?? null, status, Date.now(), id);
  }
  removeAccount(id: string): void { this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id); }

  folders(): (Folder & { accountId: string; unread: number; total: number })[] {
    return this.db.prepare(`SELECT f.account_id AS accountId, f.id, f.name, f.role, COUNT(m.id) AS total, COALESCE(SUM(m.unread), 0) AS unread
      FROM folders f LEFT JOIN messages m ON m.account_id = f.account_id AND m.folder_id = f.id
      GROUP BY f.account_id, f.id ORDER BY f.account_id,
      CASE f.role WHEN 'inbox' THEN 0 WHEN 'sent' THEN 1 WHEN 'archive' THEN 2 WHEN 'spam' THEN 4 WHEN 'trash' THEN 5 ELSE 3 END, f.name`).all() as never;
  }
  tags(): { name: string; color: number; total: number; unread: number }[] {
    return this.db.prepare(`SELECT g.name, g.color, COUNT(m.id) AS total, COALESCE(SUM(m.unread), 0) AS unread FROM tags g
      LEFT JOIN message_tags t ON t.tag = g.name LEFT JOIN messages m ON m.id = t.message_id GROUP BY g.name ORDER BY g.name`).all() as never;
  }
  addTag(name: string): void {
    this.db.prepare('INSERT OR IGNORE INTO tags (name, color) VALUES (?, (SELECT COUNT(*) FROM tags) % 8)').run(name);
  }
  dropTag(name: string): void { this.db.prepare('DELETE FROM tags WHERE name = ?').run(name); }
  setTags(id: string, tags: string[]): void {
    this.db.prepare('DELETE FROM message_tags WHERE message_id = ?').run(id);
    for (const tag of new Set(tags)) {
      this.addTag(tag);
      this.db.prepare('INSERT INTO message_tags VALUES (?, ?)').run(id, tag);
    }
  }

  sink(accountId: string): Sink {
    const key = (id: string) => `${accountId}:${id}`;
    return {
      folders: (list) => this.db.transaction(() => {
        this.db.prepare('DELETE FROM folders WHERE account_id = ?').run(accountId);
        for (const f of list) this.addFolder(accountId, f);
        // Mail of a folder that is gone would otherwise stay here, out of reach.
        this.db.prepare(`DELETE FROM messages WHERE account_id = ? AND folder_id NOT IN (SELECT id FROM folders WHERE account_id = ?)`).run(accountId, accountId);
      })(),
      tags: (names) => names.forEach((n) => this.addTag(n)),
      upsert: (messages) => this.db.transaction(() => messages.forEach((m) => this.upsert(accountId, m)))(),
      remove: (ids, folderId) => this.db.transaction(() => {
        const one = this.db.prepare('DELETE FROM messages WHERE id = ? AND (? IS NULL OR folder_id = ?)');
        for (const id of ids) one.run(key(id), folderId ?? null, folderId ?? null);
      })(),
      keepOnly: (ids, folderId) => this.db.transaction(() => {
        for (const { id } of this.db.prepare('SELECT id FROM messages WHERE account_id = ? AND (? IS NULL OR folder_id = ?)').all(accountId, folderId ?? null, folderId ?? null) as { id: string }[]) {
          if (!ids.has(id.slice(accountId.length + 1))) this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
        }
      })(),
    };
  }
  addFolder(accountId: string, f: Folder): void {
    this.db.prepare('INSERT OR REPLACE INTO folders (account_id, id, name, role) VALUES (?, ?, ?, ?)').run(accountId, f.id, f.name, f.role);
  }

  private upsert(accountId: string, m: RemoteMessage): void {
    const id = `${accountId}:${m.id}`;
    this.db.prepare(`INSERT INTO messages VALUES (@id, @accountId, @threadId, @folderId, @fromName, @fromAddr, @to, @cc, @subject, @text, @html, @date,
        @unread, @starred, @messageId, @refs, @files)
      ON CONFLICT (id) DO UPDATE SET thread_id = @threadId, folder_id = @folderId, from_name = @fromName, from_addr = @fromAddr, to_json = @to, cc_json = @cc,
        subject = @subject, text = @text, html = @html, date = @date, unread = @unread, starred = @starred, message_id = @messageId, refs = @refs, files_json = @files`)
      .run({
        id, accountId, threadId: m.threadId, folderId: m.folderId, fromName: m.from.name, fromAddr: m.from.address,
        to: JSON.stringify(m.to), cc: JSON.stringify(m.cc), subject: m.subject, text: m.text, html: m.html, date: m.date,
        unread: Number(m.unread), starred: Number(m.starred), messageId: m.messageId, refs: m.references, files: JSON.stringify(m.attachments),
      });
    this.setTags(id, m.tags);
  }

  private toMessage(r: Row): Message {
    return {
      id: r.id, accountId: r.account_id, threadId: r.thread_id, folderId: r.folder_id, tags: JSON.parse(r.tags ?? '[]') as string[],
      from: { name: r.from_name, address: r.from_addr }, to: JSON.parse(r.to_json) as Address[], cc: JSON.parse(r.cc_json) as Address[],
      subject: r.subject, text: r.text, html: r.html, date: r.date, unread: !!r.unread, starred: !!r.starred,
      messageId: r.message_id, references: r.refs, attachments: JSON.parse(r.files_json) as AttachmentInfo[],
    };
  }

  message(id: string): Message | undefined {
    const r = this.db.prepare(`SELECT m.*, ${TAGS} FROM messages m WHERE id = ?`).get(id) as Row | undefined;
    return r && this.toMessage(r);
  }
  thread(accountId: string, threadId: string): Message[] {
    return (this.db.prepare(`SELECT m.*, ${TAGS} FROM messages m WHERE account_id = ? AND thread_id = ? ORDER BY date`).all(accountId, threadId) as Row[])
      .map((r) => this.toMessage(r));
  }

  search(f: SearchFilter): Message[] {
    const where: string[] = [];
    const args: unknown[] = [];
    const add = (sql: string, ...values: unknown[]) => { where.push(sql); args.push(...values); };
    for (const word of f.query?.split(/[\s　]+/).filter(Boolean) ?? []) {
      const p = like(word);
      add(`(m.subject LIKE ? ESCAPE '\\' OR m.text LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\' OR m.from_addr LIKE ? ESCAPE '\\' OR m.to_json LIKE ? ESCAPE '\\')`, p, p, p, p, p);
    }
    if (f.accountId) add('m.account_id = ?', f.accountId);
    if (f.folderId) add('m.folder_id = ?', f.folderId);
    if (f.role) add('EXISTS (SELECT 1 FROM folders d WHERE d.account_id = m.account_id AND d.id = m.folder_id AND d.role = ?)', f.role);
    else if (!f.folderId) add(`NOT EXISTS (SELECT 1 FROM folders d WHERE d.account_id = m.account_id AND d.id = m.folder_id AND d.role IN ('trash', 'spam'))`);
    if (f.tag) add('EXISTS (SELECT 1 FROM message_tags t WHERE t.message_id = m.id AND t.tag = ?)', f.tag);
    if (f.unread !== undefined) add('m.unread = ?', Number(f.unread));
    if (f.starred !== undefined) add('m.starred = ?', Number(f.starred));
    if (f.from) add(`(m.from_addr LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\')`, like(f.from), like(f.from));
    if (f.to) add(`m.to_json LIKE ? ESCAPE '\\'`, like(f.to));
    if (f.after) add('m.date >= ?', f.after);
    if (f.before) add('m.date < ?', f.before);
    if (f.hasAttachment !== undefined) add(`(m.files_json <> '[]') = ?`, Number(f.hasAttachment));
    const cond = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // With MAX(), SQLite takes the other columns from the newest row of each thread.
    const sql = f.threads
      ? `SELECT m.*, MAX(m.date) AS newest, ${TAGS} FROM messages m ${cond} GROUP BY m.account_id, m.thread_id ORDER BY m.date DESC`
      : `SELECT m.*, ${TAGS} FROM messages m ${cond} ORDER BY m.date DESC`;
    return (this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(...args, f.limit ?? 50, f.offset ?? 0) as Row[]).map((r) => this.toMessage(r));
  }

  setFlags(ids: string[], f: { unread?: boolean; starred?: boolean }): void {
    const q = this.db.prepare('UPDATE messages SET unread = COALESCE(?, unread), starred = COALESCE(?, starred) WHERE id = ?');
    for (const id of ids) q.run(f.unread === undefined ? null : Number(f.unread), f.starred === undefined ? null : Number(f.starred), id);
  }
  setFolder(ids: string[], folderId: string): void {
    for (const id of ids) this.db.prepare('UPDATE messages SET folder_id = ? WHERE id = ?').run(folderId, id);
  }

  /** The owner's own sent mail, newest first. */
  sent(address: string | null, limit: number, offset = 0): Message[] {
    return this.search({ role: 'sent', to: address ?? undefined, limit, offset });
  }

  get(key: string): string | null { return (this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null; }
  set(key: string, value: string): void { this.db.prepare('INSERT OR REPLACE INTO kv VALUES (?, ?)').run(key, value); }

  drafts(): { id: string; mail: MailContent; updated: number }[] {
    return (this.db.prepare('SELECT * FROM drafts ORDER BY updated DESC').all() as { id: string; mail: string; updated: number }[])
      .map((d) => ({ ...d, mail: JSON.parse(d.mail) as MailContent }));
  }
  saveDraft(id: string, mail: MailContent): void { this.db.prepare('INSERT OR REPLACE INTO drafts VALUES (?, ?, ?)').run(id, JSON.stringify(mail), Date.now()); }
  /** Deletes a draft that was sent, unless it was edited since. */
  dropSentDraft(id: string, mail: MailContent): void { this.db.prepare('DELETE FROM drafts WHERE id = ? AND mail = ?').run(id, JSON.stringify(mail)); }
  deleteDraft(id: string): boolean { return this.db.prepare('DELETE FROM drafts WHERE id = ?').run(id).changes > 0; }

  outbox(): OutboxItem[] {
    return (this.db.prepare('SELECT * FROM outbox ORDER BY created DESC LIMIT 100').all() as (Omit<OutboxItem, 'mail' | 'draftId'> & { mail: string; draft_id: string | null })[])
      .map(({ draft_id, mail, ...o }) => ({ ...o, draftId: draft_id, mail: JSON.parse(mail) as MailContent }));
  }
  queue(id: string, draftId: string | null, mail: MailContent): void {
    this.db.prepare(`INSERT INTO outbox VALUES (?, ?, ?, 'waiting', NULL, ?, ?)`).run(id, draftId, JSON.stringify(mail), Date.now(), Date.now());
  }
  /** Changes the status only if it is still `from`. This is what keeps a mail from going out twice. */
  advance(id: string, from: OutboxStatus, to: OutboxStatus, error: string | null = null): boolean {
    return this.db.prepare('UPDATE outbox SET status = ?, error = ?, updated = ? WHERE id = ? AND status = ?').run(to, error, Date.now(), id, from).changes === 1;
  }
  record(via: string, action: string, detail: string): void {
    this.db.prepare('INSERT INTO log VALUES (?, ?, ?, ?)').run(Date.now(), via, action, detail);
  }
}
