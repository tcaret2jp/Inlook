import { randomUUID } from 'node:crypto';
import type { Config } from './config.js';
import type { Ask } from './ai.js';
import { bareAddress, buildMime, isAddress } from './mail.js';
import { SignInError } from './oauth.js';
import { UncertainSendError, type Folder, type Provider } from './providers/types.js';
import type { Account, MailContent, Message, OutboxItem, Store } from './store.js';

/** A request that cannot be done as asked. The text is shown to the caller. */
export class UserError extends Error {}

export class Service {
  private syncing = new Map<string, Promise<void>>();

  constructor(readonly store: Store, readonly config: Config, private providerFor: (a: Account) => Provider, readonly ask: Ask) {}

  account(id: string): Account {
    const a = this.store.account(id);
    if (!a) throw new UserError(`No account ${id}`);
    return a;
  }
  message(id: string): Message {
    const m = this.store.message(id);
    if (!m) throw new UserError(`No message ${id}`);
    return m;
  }

  sync(accountId?: string): Promise<void[]> {
    return Promise.all(this.store.accounts().filter((a) => !accountId || a.id === accountId).map((a) => {
      let run = this.syncing.get(a.id);
      if (!run) {
        run = this.syncOne(a.id).finally(() => this.syncing.delete(a.id));
        this.syncing.set(a.id, run);
      }
      return run;
    }));
  }
  private async syncOne(id: string): Promise<void> {
    const a = this.account(id);
    try {
      const cursor = await this.providerFor(a).sync(a.cursor, this.store.sink(id));
      this.store.setAccount(id, 'ok', null, cursor);
    } catch (e) {
      if (!this.store.account(id)) return; // disconnected during the sync
      this.store.setAccount(id, e instanceof SignInError ? 'sign_in' : 'error', (e as Error).message);
    }
  }

  /** Runs `fn` once per account with that account's messages. */
  private async each(ids: string[], fn: (p: Provider, messages: Message[], accountId: string) => Promise<void>): Promise<number> {
    const groups = new Map<string, Message[]>();
    for (const m of [...new Set(ids)].map((id) => this.message(id))) groups.set(m.accountId, [...(groups.get(m.accountId) ?? []), m]);
    for (const [accountId, list] of groups) await fn(this.providerFor(this.account(accountId)), list, accountId);
    return ids.length;
  }
  private remote = (m: Message) => m.id.slice(m.accountId.length + 1);

  setFlags(ids: string[], flags: { unread?: boolean; starred?: boolean }) {
    return this.each(ids, async (p, list) => {
      await p.setFlags(list.map(this.remote), flags);
      this.store.setFlags(list.map((m) => m.id), flags);
    });
  }

  folder(accountId: string, wanted: string): Folder {
    const all = this.store.folders().filter((f) => f.accountId === accountId);
    const f = all.find((x) => x.id === wanted) ?? all.find((x) => x.role === wanted) ?? all.find((x) => x.name === wanted);
    if (!f) throw new UserError(`No folder "${wanted}" in ${this.account(accountId).email}`);
    return f;
  }

  /** `wanted` is a folder id, a role (inbox, archive, trash, spam) or a name. */
  move(ids: string[], wanted: string) {
    return this.each(ids, async (p, list, accountId) => {
      const folder = this.folder(accountId, wanted);
      if (folder.role === 'sent') throw new UserError('Mail cannot be moved to Sent');
      await p.move(list.map(this.remote), folder);
      this.store.setFolder(list.map((m) => m.id), folder.id);
    });
  }

  tag(ids: string[], add: string[], remove: string[]) {
    return this.each(ids, async (p, list) => {
      await p.changeTags(list.map((m) => ({ id: this.remote(m), tags: m.tags })), add, remove);
      for (const m of list) this.store.setTags(m.id, [...m.tags, ...add].filter((t) => !remove.includes(t)));
    });
  }

  async createFolder(accountId: string, name: string) {
    if (this.store.folders().some((f) => f.accountId === accountId && f.name === name)) throw new UserError(`The folder "${name}" already exists`);
    const f = await this.providerFor(this.account(accountId)).createFolder(name);
    this.store.addFolder(accountId, f);
    return f;
  }
  private ownFolder(accountId: string, wanted: string): Folder {
    const f = this.folder(accountId, wanted);
    if (f.role) throw new UserError('This folder belongs to the mail service and cannot be changed');
    return f;
  }
  async renameFolder(accountId: string, wanted: string, name: string) {
    await this.providerFor(this.account(accountId)).renameFolder(this.ownFolder(accountId, wanted), name);
    await this.sync(accountId);
  }
  async deleteFolder(accountId: string, wanted: string) {
    const f = this.ownFolder(accountId, wanted);
    if (this.store.search({ accountId, folderId: f.id, limit: 1 }).length) throw new UserError('The folder is not empty. Move its mail first.');
    await this.providerFor(this.account(accountId)).deleteFolder(f);
    await this.sync(accountId);
  }

  async renameTag(from: string, to: string | null) {
    for (const a of this.store.accounts()) {
      const tagged = (this.store.db.prepare(`SELECT m.id FROM messages m JOIN message_tags t ON t.message_id = m.id WHERE m.account_id = ? AND t.tag = ?`)
        .all(a.id, from) as { id: string }[]).map((r) => this.message(r.id));
      await this.providerFor(a).renameTag(from, to, tagged.map((m) => ({ id: this.remote(m), tags: m.tags })));
      for (const m of tagged) this.store.setTags(m.id, [...m.tags, ...(to ? [to] : [])].filter((t) => t !== from));
    }
    if (to) this.store.addTag(to);
    this.store.dropTag(from);
  }

  attachment(messageId: string, attachmentId: string) {
    const m = this.message(messageId);
    const info = m.attachments.find((a) => a.id === attachmentId);
    if (!info) throw new UserError('No such attachment');
    return this.providerFor(this.account(m.accountId)).attachment(this.remote(m), attachmentId).then((data) => ({ ...info, data }));
  }

  /** Fills in what a reply or forward implies, and checks the addresses. */
  prepare(input: Partial<MailContent> & { replyAll?: boolean }, old?: MailContent): MailContent {
    const { replyAll, ...given } = input;
    const originalId = given.replyTo ?? given.forwardOf ?? old?.replyTo ?? old?.forwardOf ?? null;
    const original = originalId ? this.message(originalId) : null;
    const accountId = given.accountId ?? old?.accountId ?? original?.accountId ?? this.store.accounts()[0]?.id;
    if (!accountId) throw new UserError('No account is connected');
    const own = this.account(accountId).email.toLowerCase();
    const mail: MailContent = {
      to: [], cc: [], bcc: [], subject: '', body: '', replyTo: null, forwardOf: null, files: [], ...old,
      ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)), accountId,
    } as MailContent;
    if (original && original.accountId !== accountId) throw new UserError('Answer from the account that received the mail');
    if (original && given.replyTo) {
      const mine = original.from.address.toLowerCase() === own;
      if (!given.to) mail.to = mine ? original.to.map((a) => a.address) : [original.from.address];
      if (replyAll && !given.cc) {
        const known = new Set([own, ...mail.to.map((a) => bareAddress(a).toLowerCase())]);
        mail.cc = [...original.to, ...original.cc].map((a) => a.address).filter((a) => !known.has(a.toLowerCase()));
      }
    }
    if (original && !mail.subject && (given.replyTo || given.forwardOf)) {
      const prefix = given.replyTo ? 'Re: ' : 'Fwd: ';
      mail.subject = original.subject.toLowerCase().startsWith(prefix.toLowerCase().trim()) ? original.subject : prefix + original.subject;
    }
    for (const a of [...mail.to, ...mail.cc, ...mail.bcc]) if (!isAddress(bareAddress(a))) throw new UserError(`Not a mail address: ${a}`);
    return mail;
  }

  saveDraft(id: string | null, input: Partial<MailContent> & { replyAll?: boolean }) {
    const old = id ? this.store.drafts().find((d) => d.id === id)?.mail : undefined;
    if (id && !old) throw new UserError(`No draft ${id}`);
    const mail = this.prepare(input, old);
    const draftId = id ?? randomUUID();
    this.store.saveDraft(draftId, mail);
    return { id: draftId, mail };
  }

  /** Freezes the draft as it is now. What the owner approves is this copy, not a later edit. */
  async requestSend(draftId: string, byOwner: boolean): Promise<OutboxItem> {
    const draft = this.store.drafts().find((d) => d.id === draftId);
    if (!draft) throw new UserError(`No draft ${draftId}`);
    if (!draft.mail.to.length && !draft.mail.cc.length && !draft.mail.bcc.length) throw new UserError('The mail has no recipient');
    const earlier = this.store.outbox().filter((o) => o.draftId === draftId);
    if (earlier.some((o) => o.status === 'sending')) throw new UserError('This draft is being sent');
    if (!byOwner && earlier.some((o) => o.status === 'uncertain')) throw new UserError('This draft may have been sent already. The owner has to check first.');
    for (const o of earlier) this.store.advance(o.id, 'waiting', 'cancelled', 'Replaced by a newer version');
    const id = randomUUID();
    this.store.queue(id, draftId, draft.mail);
    return this.outboxItem(id);
  }
  outboxItem(id: string): OutboxItem {
    const o = this.store.outbox().find((x) => x.id === id);
    if (!o) throw new UserError(`No outgoing mail ${id}`);
    return o;
  }

  async send(id: string): Promise<OutboxItem> {
    const { mail, draftId } = this.outboxItem(id);
    if (!this.store.advance(id, 'waiting', 'sending')) throw new UserError('This mail is no longer waiting to be sent');
    try {
      const a = this.account(mail.accountId);
      const provider = this.providerFor(a);
      const originalId = mail.replyTo ?? mail.forwardOf;
      const original = originalId ? this.message(originalId) : null;
      const extra = mail.forwardOf && original
        ? await Promise.all(original.attachments.map(async (f) => ({ filename: f.name, contentType: f.type, content: (await this.attachment(original.id, f.id)).data })))
        : [];
      const mime = await buildMime(a.email, mail, original, extra);
      if (mime.length > provider.maxMessageBytes) throw new UserError(`The mail is too large (limit ${Math.floor(provider.maxMessageBytes / 1e6)} MB)`);
      await provider.send(mime, mail.replyTo && original ? original.threadId : null);
    } catch (e) {
      this.store.advance(id, 'sending', e instanceof UncertainSendError ? 'uncertain' : 'failed', (e as Error).message);
      return this.outboxItem(id);
    }
    this.store.advance(id, 'sending', 'sent');
    if (draftId) this.store.dropSentDraft(draftId, mail);
    void this.sync(mail.accountId);
    return this.outboxItem(id);
  }
}
