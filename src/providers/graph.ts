import { ApiError, call, callJson, pool, type GetToken } from './http.js';
import { htmlToText, tidy } from '../text.js';
import type { Address, Folder, Provider, RemoteMessage, Role, Sink } from './types.js';

const API = 'https://graph.microsoft.com/v1.0/me';
/** Ids that stay the same when a message moves to another folder. */
const PREFER = 'IdType="ImmutableId"';
const ROLES: [string, Role][] = [
  ['inbox', 'inbox'], ['sentitems', 'sent'], ['archive', 'archive'], ['junkemail', 'spam'], ['deleteditems', 'trash'],
];
const FIELDS = 'id,conversationId,parentFolderId,categories,from,toRecipients,ccRecipients,subject,body,receivedDateTime,isRead,isDraft,flag,internetMessageId,hasAttachments';

interface Recipient { emailAddress?: { name?: string; address?: string } }
export interface GraphMessage {
  id: string; '@removed'?: unknown; conversationId?: string; parentFolderId?: string; categories?: string[];
  from?: Recipient; toRecipients?: Recipient[]; ccRecipients?: Recipient[]; subject?: string;
  body?: { contentType: string; content: string }; receivedDateTime?: string; isRead?: boolean; isDraft?: boolean;
  flag?: { flagStatus?: string }; internetMessageId?: string; hasAttachments?: boolean;
}
interface GraphFolder { id: string; displayName: string; childFolderCount?: number }
interface Page<T> { value: T[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string }
interface GraphAttachment { id: string; name?: string; contentType?: string; size?: number }

const address = (r?: Recipient): Address => ({ name: r?.emailAddress?.name ?? '', address: r?.emailAddress?.address ?? '' });

export function parseGraph(m: GraphMessage, folderId: string, attachments: RemoteMessage['attachments'] = []): RemoteMessage {
  const html = m.body?.contentType?.toLowerCase() === 'html' ? m.body.content : null;
  return {
    id: m.id, threadId: m.conversationId ?? m.id, folderId, tags: m.categories ?? [],
    from: address(m.from), to: (m.toRecipients ?? []).map(address), cc: (m.ccRecipients ?? []).map(address),
    subject: m.subject ?? '', text: html !== null ? htmlToText(html) : tidy(m.body?.content ?? ''), html,
    date: Date.parse(m.receivedDateTime ?? '') || 0, unread: m.isRead === false, starred: m.flag?.flagStatus === 'flagged',
    messageId: m.internetMessageId ?? '', references: '', attachments,
  };
}

export class GraphProvider implements Provider {
  readonly type = 'microsoft' as const;
  /** Graph takes 4 MB per request, and the mail travels base64-encoded. */
  readonly maxMessageBytes = 2_900_000;

  constructor(private token: GetToken, private days: number, private sentDays: number) {}

  private req<T>(url: string, method = 'GET', json?: unknown): Promise<T> {
    const full = url.startsWith('https://') ? url : API + url;
    // Paging links come from the server; the token must not follow one anywhere else.
    if (new URL(full).origin !== 'https://graph.microsoft.com') throw new Error('Unexpected link from Graph');
    return callJson<T>(this.token, full, { method, json, headers: { Prefer: PREFER } });
  }

  private async all<T>(url: string): Promise<T[]> {
    const out: T[] = [];
    for (let next: string | undefined = url; next;) {
      const p: Page<T> = await this.req<Page<T>>(next);
      out.push(...p.value);
      next = p['@odata.nextLink'];
    }
    return out;
  }

  private async folders(): Promise<Folder[]> {
    const roles = new Map<string, Role>();
    const skip = new Set<string>();
    await Promise.all([...ROLES, ['drafts', null], ['outbox', null]].map(async (entry) => {
      const [name, role] = entry as [string, Role | null];
      try {
        const { id } = await this.req<GraphFolder>(`/mailFolders/${name}?$select=id`);
        if (role) roles.set(id, role); else skip.add(id);
      } catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; }
    }));
    const out: Folder[] = [];
    const walk = async (url: string, prefix: string): Promise<void> => {
      for (const f of await this.all<GraphFolder>(url)) {
        if (skip.has(f.id)) continue;
        out.push({ id: f.id, name: prefix + f.displayName, role: roles.get(f.id) ?? null });
        if (f.childFolderCount) await walk(`/mailFolders/${f.id}/childFolders?$top=100`, `${prefix}${f.displayName}/`);
      }
    };
    await walk('/mailFolders?$top=100', '');
    return out;
  }

  async sync(cursor: string | null, sink: Sink): Promise<string> {
    const old = cursor ? (JSON.parse(cursor) as Record<string, string>) : {};
    const folders = await this.folders();
    sink.folders(folders);
    const next: Record<string, string> = {};
    for (const folder of folders) {
      try { next[folder.id] = await this.delta(folder, old[folder.id], sink); }
      catch (e) {
        if (!(e instanceof ApiError && e.status === 410)) throw e; // position expired: read the folder again
        const seen = new Set<string>();
        next[folder.id] = await this.delta(folder, undefined, sink, seen);
        sink.keepOnly(seen, folder.id);
      }
    }
    return JSON.stringify(next);
  }

  private async delta(folder: Folder, link: string | undefined, sink: Sink, seen?: Set<string>): Promise<string> {
    const since = new Date(Date.now() - (folder.role === 'sent' ? this.sentDays : this.days) * 86_400_000).toISOString();
    let url = link ?? `/mailFolders/${folder.id}/messages/delta?$select=${FIELDS}&$filter=${encodeURIComponent(`receivedDateTime ge ${since}`)}`;
    for (;;) {
      const page = await this.req<Page<GraphMessage>>(url);
      const found: RemoteMessage[] = [];
      await pool(page.value.filter((m) => !m['@removed'] && !m.isDraft), 4, async (item) => {
        let m = item;
        // A change may come with only some of the fields.
        if (FIELDS.split(',').some((f) => f !== 'flag' && f !== 'from' && !(f in m))) {
          try { m = await this.req<GraphMessage>(`/messages/${item.id}?$select=${FIELDS}`); }
          catch (e) { if (e instanceof ApiError && e.status === 404) return; throw e; }
          if (m.isDraft) return;
        }
        seen?.add(m.id);
        const files = m.hasAttachments
          ? (await this.all<GraphAttachment>(`/messages/${m.id}/attachments?$select=id,name,contentType,size`))
            .map((a) => ({ id: a.id, name: a.name ?? 'attachment', type: a.contentType ?? 'application/octet-stream', size: a.size ?? 0 }))
          : [];
        found.push(parseGraph(m, folder.id, files));
      });
      sink.upsert(found);
      sink.remove(page.value.filter((m) => m['@removed']).map((m) => m.id), folder.id);
      if (page['@odata.deltaLink']) return page['@odata.deltaLink'];
      if (!page['@odata.nextLink']) throw new Error('Graph gave no link to continue');
      url = page['@odata.nextLink'];
    }
  }

  private patch(id: string, json: unknown) { return this.req(`/messages/${id}`, 'PATCH', json); }

  async setFlags(ids: string[], f: { unread?: boolean; starred?: boolean }): Promise<void> {
    const change: Record<string, unknown> = {};
    if (f.unread !== undefined) change.isRead = !f.unread;
    if (f.starred !== undefined) change.flag = { flagStatus: f.starred ? 'flagged' : 'notFlagged' };
    await pool(ids, 4, async (id) => { await this.patch(id, change); });
  }
  async move(ids: string[], folder: Folder): Promise<void> {
    await pool(ids, 4, async (id) => { await this.req(`/messages/${id}/move`, 'POST', { destinationId: folder.id }); });
  }
  async changeTags(messages: { id: string }[], add: string[], remove: string[]): Promise<void> {
    await pool(messages, 4, async (m) => {
      // Ask first: a tag added in Outlook since the last sync must survive.
      const { categories = [] } = await this.req<GraphMessage>(`/messages/${m.id}?$select=categories`);
      await this.patch(m.id, { categories: [...new Set([...categories, ...add])].filter((t) => !remove.includes(t)) });
    });
  }
  async createFolder(name: string): Promise<Folder> {
    const f = await this.req<GraphFolder>('/mailFolders', 'POST', { displayName: name });
    return { id: f.id, name: f.displayName, role: null };
  }
  async renameFolder(folder: Folder, name: string): Promise<void> {
    await this.req(`/mailFolders/${folder.id}`, 'PATCH', { displayName: name });
  }
  async deleteFolder(folder: Folder): Promise<void> {
    // The local copy holds recent mail only, so ask the server whether the folder is really empty.
    const f = await this.req<{ totalItemCount: number; childFolderCount: number }>(`/mailFolders/${folder.id}?$select=totalItemCount,childFolderCount`);
    if (f.totalItemCount || f.childFolderCount) throw new Error('The folder is not empty');
    await this.req(`/mailFolders/${folder.id}`, 'DELETE');
  }
  async renameTag(from: string, to: string | null): Promise<void> {
    const tagged = await this.all<{ id: string }>(`/messages?$select=id&$top=100&$filter=${encodeURIComponent(`categories/any(c:c eq '${from.replace(/'/g, "''")}')`)}`);
    await this.changeTags(tagged, to ? [to] : [], [from]);
  }
  async attachment(messageId: string, attachmentId: string): Promise<Buffer> {
    const res = await call(this.token, `${API}/messages/${messageId}/attachments/${attachmentId}/$value`, { headers: { Prefer: PREFER } });
    return Buffer.from(await res.arrayBuffer());
  }
  async send(mime: Buffer): Promise<void> {
    // Outlook threads the reply by its In-Reply-To header.
    await call(this.token, `${API}/sendMail`, {
      method: 'POST', body: mime.toString('base64'), once: true, headers: { 'Content-Type': 'text/plain' },
    });
  }
}
