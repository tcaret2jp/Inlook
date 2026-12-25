import { ApiError, call, callJson, pool, type GetToken } from './http.js';
import { htmlToText, tidy } from '../text.js';
import type { Address, AttachmentInfo, Folder, Provider, RemoteMessage, Role, Sink } from './types.js';
import addressparser from 'nodemailer/lib/addressparser';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** Gmail has only labels. Labels below this one act as folders; every other user label is a tag. */
export const FOLDER_PREFIX = 'Folders/';
const ARCHIVE = 'ARCHIVE';
const SYSTEM: Folder[] = [
  { id: 'INBOX', name: 'Inbox', role: 'inbox' },
  { id: 'SENT', name: 'Sent', role: 'sent' },
  { id: ARCHIVE, name: 'Archive', role: 'archive' },
  { id: 'SPAM', name: 'Spam', role: 'spam' },
  { id: 'TRASH', name: 'Trash', role: 'trash' },
];

interface Label { id: string; name: string; type?: string }
interface Part {
  partId?: string; mimeType?: string; filename?: string;
  headers?: { name: string; value: string }[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: Part[];
}
export interface GmailMessage { id: string; threadId: string; labelIds?: string[]; internalDate?: string; payload?: Part }

const header = (p: Part | undefined, name: string) =>
  p?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? '';

function decodeBody(part: Part): string {
  const buf = Buffer.from(part.body?.data ?? '', 'base64url');
  const charset = /charset="?([\w.:-]+)/i.exec(header(part, 'content-type'))?.[1] ?? 'utf-8';
  // Gmail normally hands out UTF-8 whatever the header says. Fall back to the header if it did not.
  const iso2022 = buf.includes('\x1b$');
  try {
    if (!iso2022) return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch { /* not UTF-8 */ }
  try { return new TextDecoder(iso2022 ? 'iso-2022-jp' : charset).decode(buf); } catch { return buf.toString('utf8'); }
}

export function addresses(value: string): Address[] {
  return addressparser(value, { flatten: true }).map((a) => ({ name: a.name ?? '', address: a.address ?? '' })).filter((a) => a.address);
}

export function parseGmail(m: GmailMessage, labels: Map<string, Label>): RemoteMessage | null {
  const ids = new Set(m.labelIds ?? []);
  if (ids.has('DRAFT') || ids.has('CHAT')) return null;
  let text = '';
  let html = '';
  const attachments: AttachmentInfo[] = [];
  const walk = (p: Part): void => {
    if (p.filename) {
      attachments.push({ id: p.partId ?? '', name: p.filename, type: p.mimeType ?? 'application/octet-stream', size: p.body?.size ?? 0 });
    } else if (p.mimeType === 'text/plain') text += (text ? '\n' : '') + decodeBody(p);
    else if (p.mimeType === 'text/html') html += decodeBody(p);
    p.parts?.forEach(walk);
  };
  if (m.payload) walk(m.payload);

  const user = [...ids].map((id) => labels.get(id)).filter((l): l is Label => l?.type === 'user');
  const folder = user.find((l) => l.name.startsWith(FOLDER_PREFIX));
  const folderId = ids.has('TRASH') ? 'TRASH' : ids.has('SPAM') ? 'SPAM' : folder ? folder.id
    : ids.has('INBOX') ? 'INBOX' : ids.has('SENT') ? 'SENT' : ARCHIVE;
  return {
    id: m.id, threadId: m.threadId, folderId,
    tags: user.filter((l) => !l.name.startsWith(FOLDER_PREFIX)).map((l) => l.name),
    from: addresses(header(m.payload, 'from'))[0] ?? { name: '', address: '' },
    to: addresses(header(m.payload, 'to')), cc: addresses(header(m.payload, 'cc')),
    subject: header(m.payload, 'subject'),
    text: text.trim() ? tidy(text) : htmlToText(html), html: html || null,
    date: Number(m.internalDate ?? 0), unread: ids.has('UNREAD'), starred: ids.has('STARRED'),
    messageId: header(m.payload, 'message-id'), references: header(m.payload, 'references'), attachments,
  };
}

export class GmailProvider implements Provider {
  readonly type = 'google' as const;
  readonly maxMessageBytes = 25_000_000;
  private labels = new Map<string, Label>();

  constructor(private token: GetToken, private days: number, private sentDays: number) {}

  private get<T>(path: string) { return callJson<T>(this.token, API + path); }
  private post<T>(path: string, json: unknown) { return callJson<T>(this.token, API + path, { method: 'POST', json }); }

  private async loadLabels(): Promise<void> {
    const { labels = [] } = await this.get<{ labels?: Label[] }>('/labels');
    this.labels = new Map(labels.map((l) => [l.id, l]));
  }

  private async fetchInto(ids: string[], sink: Sink): Promise<void> {
    for (let i = 0; i < ids.length; i += 50) {
      const found: RemoteMessage[] = [];
      await pool(ids.slice(i, i + 50), 5, async (id) => {
        try {
          const raw = await this.get<GmailMessage>(`/messages/${id}?format=full`);
          await this.loadBodies(id, raw.payload);
          const m = parseGmail(raw, this.labels);
          if (m) found.push(m); else sink.remove([id]);
        } catch (e) {
          if (e instanceof ApiError && e.status === 404) sink.remove([id]); else throw e;
        }
      });
      sink.upsert(found);
    }
  }

  /** Gmail hands out long texts like attachments, by reference. */
  private async loadBodies(id: string, p?: Part): Promise<void> {
    if (!p) return;
    if (!p.filename && p.mimeType?.startsWith('text/') && p.body?.attachmentId && !p.body.data) {
      p.body.data = (await this.get<{ data: string }>(`/messages/${id}/attachments/${p.body.attachmentId}`)).data;
    }
    for (const x of p.parts ?? []) await this.loadBodies(id, x);
  }

  private async list(q: string, labelId = ''): Promise<string[]> {
    const ids: string[] = [];
    let page = '';
    do {
      const r = await this.get<{ messages?: { id: string }[]; nextPageToken?: string }>(
        `/messages?maxResults=500&includeSpamTrash=true&q=${encodeURIComponent(q)}${labelId && `&labelIds=${labelId}`}${page && `&pageToken=${page}`}`);
      ids.push(...(r.messages ?? []).map((m) => m.id));
      page = r.nextPageToken ?? '';
    } while (page);
    return ids;
  }

  async sync(cursor: string | null, sink: Sink): Promise<string> {
    await this.loadLabels();
    const user = [...this.labels.values()].filter((l) => l.type === 'user');
    sink.folders([...SYSTEM, ...user.filter((l) => l.name.startsWith(FOLDER_PREFIX))
      .map((l) => ({ id: l.id, name: l.name.slice(FOLDER_PREFIX.length), role: null }))]);
    sink.tags(user.filter((l) => !l.name.startsWith(FOLDER_PREFIX) && l.name !== FOLDER_PREFIX.slice(0, -1)).map((l) => l.name));

    if (cursor) {
      try { return await this.incremental(cursor, sink); }
      catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; } // history expired
    }
    // Read the position first: whatever changes during the full read comes again in the next sync.
    const { historyId } = await this.get<{ historyId: string }>('/profile');
    const ids = new Set([...await this.list(`newer_than:${this.days}d -in:chats -in:drafts`), ...await this.list(`in:sent newer_than:${this.sentDays}d`)]);
    await this.fetchInto([...ids], sink);
    sink.keepOnly(ids);
    return historyId;
  }

  private async incremental(cursor: string, sink: Sink): Promise<string> {
    const changed = new Set<string>();
    const deleted = new Set<string>();
    let page = '';
    let next = cursor;
    do {
      const r = await this.get<{ history?: Record<string, unknown>[]; historyId: string; nextPageToken?: string }>(
        `/history?maxResults=500&startHistoryId=${cursor}${page && `&pageToken=${page}`}`);
      for (const h of r.history ?? []) {
        for (const key of ['messagesAdded', 'labelsAdded', 'labelsRemoved', 'messagesDeleted']) {
          for (const x of (h[key] as { message: { id: string } }[] | undefined) ?? []) {
            (key === 'messagesDeleted' ? deleted : changed).add(x.message.id);
          }
        }
      }
      next = r.historyId;
      page = r.nextPageToken ?? '';
    } while (page);
    sink.remove([...deleted]);
    await this.fetchInto([...changed].filter((id) => !deleted.has(id)), sink);
    return next;
  }

  private async modify(ids: string[], addLabelIds: string[], removeLabelIds: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += 1000) {
      await this.post('/messages/batchModify', { ids: ids.slice(i, i + 1000), addLabelIds, removeLabelIds });
    }
  }

  async setFlags(ids: string[], f: { unread?: boolean; starred?: boolean }): Promise<void> {
    const add: string[] = [];
    const remove: string[] = [];
    if (f.unread !== undefined) (f.unread ? add : remove).push('UNREAD');
    if (f.starred !== undefined) (f.starred ? add : remove).push('STARRED');
    await this.modify(ids, add, remove);
  }

  async move(ids: string[], folder: Folder): Promise<void> {
    if (folder.role === 'sent') throw new Error('Mail cannot be moved to Sent');
    if (!this.labels.size) await this.loadLabels();
    const places = ['INBOX', 'SPAM', 'TRASH', ...[...this.labels.values()].filter((l) => l.name.startsWith(FOLDER_PREFIX)).map((l) => l.id)];
    await this.modify(ids, folder.id === ARCHIVE ? [] : [folder.id], places.filter((p) => p !== folder.id));
  }

  private async labelId(name: string): Promise<string> {
    const find = () => [...this.labels.values()].find((l) => l.type === 'user' && l.name === name)?.id;
    if (!find()) await this.loadLabels();
    const id = find();
    if (id) return id;
    const made = await this.post<Label>('/labels', { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
    this.labels.set(made.id, { ...made, type: 'user' });
    return made.id;
  }

  async changeTags(messages: { id: string }[], add: string[], remove: string[]): Promise<void> {
    const ids = messages.map((m) => m.id);
    await this.modify(ids, await Promise.all(add.map((t) => this.labelId(t))), await Promise.all(remove.map((t) => this.labelId(t))));
  }

  async createFolder(name: string): Promise<Folder> {
    return { id: await this.labelId(FOLDER_PREFIX + name), name, role: null };
  }
  async renameFolder(folder: Folder, name: string): Promise<void> {
    await callJson(this.token, `${API}/labels/${folder.id}`, { method: 'PATCH', json: { name: FOLDER_PREFIX + name } });
  }
  async deleteFolder(folder: Folder): Promise<void> {
    // The local copy holds recent mail only.
    if ((await this.list('', folder.id)).length) throw new Error('The folder is not empty');
    await call(this.token, `${API}/labels/${folder.id}`, { method: 'DELETE' });
  }
  async renameTag(from: string, to: string | null): Promise<void> {
    await this.loadLabels();
    const all = [...this.labels.values()].filter((l) => l.type === 'user');
    const id = all.find((l) => l.name === from)?.id;
    if (!id) return;
    if (to && !all.some((l) => l.name === to)) {
      await callJson(this.token, `${API}/labels/${id}`, { method: 'PATCH', json: { name: to } });
      return;
    }
    // Every message with the tag, also those too old to be here. Deleting the label takes it off all of them.
    if (to) await this.modify(await this.list('', id), [await this.labelId(to)], []);
    await call(this.token, `${API}/labels/${id}`, { method: 'DELETE' });
  }

  async attachment(messageId: string, partId: string): Promise<Buffer> {
    const m = await this.get<GmailMessage>(`/messages/${messageId}?format=full`);
    const find = (p?: Part): Part | undefined => !p ? undefined : p.partId === partId && p.filename ? p
      : p.parts?.map(find).find((x) => x);
    const body = find(m.payload)?.body;
    if (!body) throw new Error('Attachment not found');
    const data = body.data ?? (await this.get<{ data: string }>(`/messages/${messageId}/attachments/${body.attachmentId}`)).data;
    return Buffer.from(data, 'base64url');
  }

  async send(mime: Buffer, threadId: string | null): Promise<void> {
    const boundary = `inlook${Date.now()}`;
    const meta = JSON.stringify(threadId ? { threadId } : {});
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`),
      mime, Buffer.from(`\r\n--${boundary}--`),
    ]);
    await call(this.token, 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart', {
      method: 'POST', body, once: true, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    });
  }
}
