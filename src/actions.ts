import { z } from 'zod';
import { compose, learnStyle } from './ai.js';
import { bareAddress } from './mail.js';
import type { Message, OutboxItem } from './store.js';
import { UserError, type Service } from './service.js';

export type Via = 'app' | 'api' | 'mcp';
export interface Action {
  name: string;
  description: string;
  input: z.ZodObject;
  /** Only the owner, in the app itself. Never offered to an AI. */
  ownerOnly?: boolean;
  readOnly?: boolean;
  run(s: Service, input: never, via: Via): unknown;
}

function action<S extends z.ZodRawShape>(name: string, description: string, shape: S,
  run: (s: Service, input: z.infer<z.ZodObject<S>>, via: Via) => unknown, extra: Pick<Action, 'ownerOnly' | 'readOnly'> = {}): Action {
  return { name, description, input: z.strictObject(shape), run: run as Action['run'], ...extra };
}

const ids = z.array(z.string()).min(1).max(500).describe('Message ids');
const name = z.string().trim().min(1).max(100).regex(/^[^\p{Cc}]+$/u);
const account = z.string().describe('Account id from list_accounts');
const folder = z.string().describe('Folder id, name, or one of inbox, archive, trash, spam');
const day = z.string().describe('Date or time, ISO 8601').transform((s, c) => {
  const t = Date.parse(s);
  if (Number.isNaN(t)) { c.addIssue('Not a date'); return z.NEVER; }
  return t;
});
const read = { readOnly: true };

const brief = ({ text, html, references, messageId, ...m }: Message) => ({ ...m, snippet: text.replace(/\s+/g, ' ').slice(0, 160) });
const full = ({ html, references, messageId, ...m }: Message) => m;
const outgoing = (o: OutboxItem) => ({ ...o, mail: { ...o.mail, files: o.mail.files.map((f) => ({ name: f.name, type: f.type })) } });
const count = async (n: Promise<number>) => ({ changed: await n });

const mailFields = {
  accountId: account.optional(), to: z.array(z.string()).optional(), cc: z.array(z.string()).optional(), bcc: z.array(z.string()).optional(),
  subject: z.string().max(990).regex(/^[^\r\n]*$/).optional(), body: z.string().optional().describe('Plain text, without the quoted original (it is added on sending)'),
  replyTo: z.string().optional().describe('Id of the message to answer. Recipients and subject are filled in.'),
  replyAll: z.boolean().optional(),
  forwardOf: z.string().optional().describe('Id of the message to forward, with its attachments'),
  files: z.array(z.object({ name: z.string(), type: z.string(), data: z.base64() })).optional().describe('Attachments, base64'),
};

export const actions: Action[] = [
  action('list_accounts', 'Mail accounts and the state of their sync.', {}, (s) => s.store.accounts().map(({ cursor, ...a }) => a), read),
  action('list_folders', 'Folders of every account, with the number of messages. A message is in one folder.', {}, (s) => s.store.folders(), read),
  action('list_tags', 'Tags. They are shared by all accounts; a message can have many.', {}, (s) => s.store.tags(), read),
  action('search_messages', 'Finds messages, newest first. All conditions must hold. Trash and spam are left out unless named.', {
    query: z.string().optional().describe('Words that must appear in the subject, text, sender or recipients'),
    accountId: account.optional(), folder: folder.optional(), tag: z.string().optional(), unread: z.boolean().optional(), starred: z.boolean().optional(),
    from: z.string().optional(), to: z.string().optional(), after: day.optional(), before: day.optional(), hasAttachment: z.boolean().optional(),
    threads: z.boolean().optional().describe('Only the newest match of each conversation'),
    limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional(),
  }, (s, { folder: f, ...rest }) => {
    const role = (['inbox', 'sent', 'archive', 'trash', 'spam'] as const).find((r) => r === f);
    if (!f || role) return s.store.search({ ...rest, role }).map(brief);
    if (rest.accountId) return s.store.search({ ...rest, folderId: s.folder(rest.accountId, f).id }).map(brief);
    const found = s.store.folders().filter((x) => x.id === f || x.name === f);
    if (!found.length) throw new UserError(`No folder "${f}"`);
    if (found.length > 1) throw new UserError(`Several accounts have a folder "${f}". Name the account too.`);
    return s.store.search({ ...rest, accountId: found[0]!.accountId, folderId: found[0]!.id }).map(brief);
  }, read),
  action('get_message', 'One message with its text.', { id: z.string() }, (s, { id }) => full(s.message(id)), read),
  action('get_thread', 'The whole conversation a message belongs to, oldest first.', { id: z.string() }, (s, { id }) => {
    const m = s.message(id);
    return s.store.thread(m.accountId, m.threadId).map(full);
  }, read),
  action('get_attachment', 'One attachment, base64.', { messageId: z.string(), attachmentId: z.string() }, async (s, i) => {
    const { data, ...info } = await s.attachment(i.messageId, i.attachmentId);
    return { ...info, data: data.toString('base64') };
  }, read),
  action('sync_now', 'Fetches new mail now.', { accountId: account.optional() }, async (s, i) => {
    await s.sync(i.accountId);
    return s.store.accounts().map(({ cursor, ...a }) => a);
  }),

  action('mark_read', 'Marks messages read, or unread.', { ids, read: z.boolean() }, (s, i) => count(s.setFlags(i.ids, { unread: !i.read }))),
  action('star', 'Stars messages, or takes the star away.', { ids, starred: z.boolean() }, (s, i) => count(s.setFlags(i.ids, { starred: i.starred }))),
  action('move', 'Moves messages to a folder of their account. Use "archive", "trash" (recoverable), "spam", or "inbox" to put mail back.', { ids, folder }, (s, i) => count(s.move(i.ids, i.folder))),
  action('tag', 'Adds and removes tags. New tags are created.', { ids, add: z.array(name).optional(), remove: z.array(name).optional() },
    (s, i) => count(s.tag(i.ids, i.add ?? [], i.remove ?? []))),
  action('create_folder', 'Creates a folder in an account.', { accountId: account, name }, (s, i) => s.createFolder(i.accountId, i.name)),
  action('rename_folder', 'Renames a folder.', { accountId: account, folder, name }, async (s, i) => { await s.renameFolder(i.accountId, i.folder, i.name); return { ok: true }; }),
  action('delete_folder', 'Deletes an empty folder.', { accountId: account, folder }, async (s, i) => { await s.deleteFolder(i.accountId, i.folder); return { ok: true }; }),
  action('create_tag', 'Creates a tag.', { name }, (s, i) => { s.store.addTag(i.name); return { ok: true }; }),
  action('rename_tag', 'Renames a tag on every message.', { from: name, to: name }, async (s, i) => { if (i.from !== i.to) await s.renameTag(i.from, i.to); return { ok: true }; }),
  action('delete_tag', 'Removes a tag from every message and deletes it. The messages stay.', { name }, async (s, i) => { await s.renameTag(i.name, null); return { ok: true }; }),

  action('list_drafts', 'Drafts, newest first.', {}, (s) => s.store.drafts().map((d) => ({ ...d, mail: { ...d.mail, files: d.mail.files.map((f) => ({ name: f.name, type: f.type })) } })), read),
  action('save_draft', 'Creates a draft, or changes the one with this id. Nothing is sent.', { id: z.string().optional(), ...mailFields }, (s, { id, ...mail }) => {
    const d = s.saveDraft(id ?? null, mail);
    return { id: d.id, mail: { ...d.mail, files: d.mail.files.map((f) => ({ name: f.name, type: f.type })) } };
  }),
  action('delete_draft', 'Deletes a draft.', { id: z.string() }, (s, i) => ({ deleted: s.store.deleteDraft(i.id) })),
  action('write_with_ai', 'Writes text in the owner\'s own style, learned from mail they sent before. Returns the text; save it with save_draft.', {
    request: z.string().max(5000).describe('What the mail should say'), replyTo: z.string().optional().describe('Id of the message to answer'),
    to: z.string().optional().describe('Recipient of a new mail'), currentText: z.string().max(50_000).optional().describe('Text to rework'),
  }, (s, i) => {
    const own = s.store.accounts().map((a) => a.email.toLowerCase());
    const m = i.replyTo ? s.message(i.replyTo) : null;
    const mine = m && own.includes(m.from.address.toLowerCase());
    const to = i.to ? bareAddress(i.to) : m ? (mine ? m.to[0]?.address : m.from.address) ?? null : null;
    return compose(s.ask, s.store, { request: i.request, to, thread: m ? s.store.thread(m.accountId, m.threadId).filter((x) => x.date <= m.date) : [], ownAddresses: own, currentText: i.currentText });
  }),
  action('get_style', 'What was learned about how the owner writes.', {}, (s) => ({ style: s.store.get('style') }), read),
  action('learn_style', 'Studies the owner\'s sent mail again and replaces the style notes.', {}, async (s) => ({ style: await learnStyle(s.ask, s.store) })),

  action('request_send', 'Asks to send a draft exactly as it is now. By default the owner must approve it in the app first; the status tells whether it is waiting or sent.', { draftId: z.string() }, async (s, i, via) => {
    const o = await s.requestSend(i.draftId, via === 'app');
    return outgoing(via !== 'app' && s.config.aiSend === 'direct' ? await s.send(o.id) : o);
  }),
  action('list_outbox', 'Mail that waits for approval, was sent, or failed.', {}, (s) => s.store.outbox().map((o) => {
    // Whoever approves must see everything that leaves, the original mail and its files included.
    const m = s.store.message(o.mail.replyTo ?? o.mail.forwardOf ?? '');
    return { ...outgoing(o), original: m ? { from: m.from, subject: m.subject, text: m.text, files: o.mail.forwardOf ? m.attachments.map((f) => f.name) : [] } : null };
  }), read),
  action('cancel_send', 'Takes back mail that still waits for approval.', { id: z.string() }, (s, i) => ({ cancelled: s.store.advance(i.id, 'waiting', 'cancelled') })),
  action('approve_send', 'Sends mail that waits for approval.', { id: z.string() }, async (s, i) => outgoing(await s.send(i.id)), { ownerOnly: true }),
];
