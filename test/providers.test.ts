import { afterEach, describe, expect, it, vi } from 'vitest';
import { addresses, GmailProvider, parseGmail } from '../src/providers/gmail.js';
import { GraphProvider } from '../src/providers/graph.js';
import { UncertainSendError } from '../src/providers/types.js';
import { Store } from '../src/store.js';
import { htmlToText, stripQuoted } from '../src/text.js';

afterEach(() => vi.unstubAllGlobals());
const token = async () => 'secret';
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64url');
function stub(answer: (url: URL, init: RequestInit) => unknown) {
  const calls: { url: string; method: string; body: unknown; headers: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
    calls.push({ url: u, method: init.method ?? 'GET', body: init.body, headers: init.headers as Record<string, string> });
    const r = answer(new URL(u), init);
    return r instanceof Response ? r : new Response(JSON.stringify(r ?? {}));
  });
  return calls;
}

describe('text', () => {
  it('turns HTML into text and never leaves the content of scripts', () => {
    expect(htmlToText('<head><title>x</title></head><p>A &amp; B&nbsp;<b>c</b></p><script>bad()</script><div>次</div>')).toBe('A & B c\n\n次');
  });
  it('stays quick on hostile HTML', () => {
    const t = Date.now();
    htmlToText('<div '.repeat(100_000)); htmlToText('<style>'.repeat(50_000)); htmlToText('<div>'.repeat(200_000));
    expect(Date.now() - t).toBeLessThan(2000);
  });
  it('cuts quoted mail', () => {
    expect(stripQuoted('了解です\n\n2026年12月8日(火) 13:50 店 <a@b.example>:\n> 明日は？')).toBe('了解です');
    expect(stripQuoted('ok\n\nOn Tue, Dec 8, 2026 at 1:50 PM A <a@b.example> wrote:\n> x')).toBe('ok');
  });
});

describe('Gmail', () => {
  const labels = new Map([['L1', { id: 'L1', name: '課題', type: 'user' }], ['L2', { id: 'L2', name: 'Folders/後期', type: 'user' }], ['INBOX', { id: 'INBOX', name: 'INBOX', type: 'system' }]]);
  it('reads folders, tags, nested parts and old Japanese encodings', () => {
    const iso = Buffer.concat([Buffer.from('\x1b$B'), Buffer.from([0x46, 0x7c, 0x4b, 0x5c]), Buffer.from('\x1b(B')]); // 日本
    const m = parseGmail({ id: '1', threadId: 't', labelIds: ['INBOX', 'UNREAD', 'L1', 'L2'], internalDate: '5', payload: {
      mimeType: 'multipart/mixed', headers: [{ name: 'From', value: '"山田, 花子" <y@u.example>' }, { name: 'Subject', value: 'S' }],
      parts: [{ mimeType: 'multipart/alternative', parts: [{ mimeType: 'text/plain', headers: [{ name: 'Content-Type', value: 'text/plain; charset=ISO-2022-JP' }], body: { data: b64(iso) } }] },
        { partId: '1', filename: 'a.pdf', mimeType: 'application/pdf', body: { size: 9, attachmentId: 'x' } }] } }, labels)!;
    expect(m).toMatchObject({ folderId: 'L2', tags: ['課題'], unread: true, text: '日本', from: { name: '山田, 花子', address: 'y@u.example' }, attachments: [{ id: '1', name: 'a.pdf' }] });
    expect(parseGmail({ id: '2', threadId: 't', labelIds: ['DRAFT'] }, labels)).toBeNull();
    expect(addresses('G: a@b.example, c@d.example;').map((a) => a.address)).toEqual(['a@b.example', 'c@d.example']);
  });
  it('follows the history, and reads all again once it has expired', async () => {
    const store = new Store(':memory:'); store.addAccount('g', 'google', 'me@x.example');
    const msg = (id: string) => ({ id, threadId: id, labelIds: ['INBOX'], internalDate: '1', payload: { mimeType: 'text/plain', headers: [], body: { data: b64(id) } } });
    let expired = false;
    stub((u) => {
      const p = u.pathname.replace('/gmail/v1/users/me', '');
      if (p === '/labels') return { labels: [...labels.values()] };
      if (p === '/profile') return { historyId: '10' };
      if (p === '/messages') return { messages: (expired ? ['c'] : ['a', 'b']).map((id) => ({ id })) };
      if (p === '/history') return expired ? new Response('{}', { status: 404 }) : { historyId: '11', history: [{ messagesDeleted: [{ message: { id: 'a' } }], messagesAdded: [{ message: { id: 'n' } }] }] };
      return msg(p.split('/')[2]!);
    });
    const g = new GmailProvider(token, 30, 30);
    expect(await g.sync(null, store.sink('g'))).toBe('10');
    const have = () => store.search({}).map((m) => m.id).sort();
    expect(have()).toEqual(['g:a', 'g:b']);
    expect(await g.sync('10', store.sink('g'))).toBe('11');
    expect(have()).toEqual(['g:b', 'g:n']);
    expired = true;
    await g.sync('11', store.sink('g'));
    expect(have()).toEqual(['g:c']);
  });
  it('never repeats a send with an unknown outcome', async () => {
    const calls = stub(() => new Response('', { status: 503 }));
    await expect(new GmailProvider(token, 1, 1).send(Buffer.from('x'), null)).rejects.toBeInstanceOf(UncertainSendError);
    expect(calls).toHaveLength(1);
  });
});

describe('Gmail beyond the local copy', () => {
  it('merges tags on all mail, refuses to delete a folder with old mail, and loads long texts', async () => {
    const list = [{ id: 'L1', name: 'A', type: 'user' }, { id: 'L3', name: 'B', type: 'user' }];
    const calls = stub((u) => {
      if (u.pathname.endsWith('/labels')) return { labels: list };
      if (u.pathname.endsWith('/messages') && u.searchParams.get('labelIds')) return { messages: [{ id: 'old' }] };
      if (u.pathname.endsWith('/messages')) return { messages: [{ id: 'm' }] };
      if (u.pathname.endsWith('/profile')) return { historyId: '1' };
      if (u.pathname.endsWith('/attachments/big')) return { data: b64('長い本文') };
      if (u.pathname.endsWith('/messages/m')) return { id: 'm', threadId: 'm', labelIds: [], payload: { mimeType: 'text/plain', body: { attachmentId: 'big' } } };
      return {};
    });
    const g = new GmailProvider(token, 1, 1);
    await g.renameTag('A', 'B');
    const order = calls.filter((c) => c.method !== 'GET');
    expect(JSON.parse(order[0]!.body as string)).toMatchObject({ ids: ['old'], addLabelIds: ['L3'] });
    expect(order[1]!.method).toBe('DELETE');
    await expect(g.deleteFolder({ id: 'L9', name: 'x', role: null })).rejects.toThrow('not empty');
    const store = new Store(':memory:'); store.addAccount('g', 'google', 'me@x.example');
    await g.sync(null, store.sink('g'));
    expect(store.message('g:m')!.text).toBe('長い本文');
  });
});

describe('Microsoft Graph', () => {
  it('keeps tags added in Outlook meanwhile', async () => {
    const calls = stub((_u, init) => (init.method === 'PATCH' ? {} : { categories: ['Outlook'] }));
    await new GraphProvider(token, 1, 1).changeTags([{ id: '1' }], ['新'], []);
    expect(JSON.parse(calls[1]!.body as string)).toEqual({ categories: ['Outlook', '新'] });
  });
  it('forgets deleted mail after the position expired', async () => {
    const store = new Store(':memory:'); store.addAccount('u', 'microsoft', 'me@u.example');
    let expired = false;
    stub((u) => {
      const p = u.pathname.replace('/v1.0/me', '');
      if (/^\/mailFolders\/[a-z]+$/.test(p)) return new Response('{}', { status: 404 });
      if (p === '/mailFolders') return { value: [{ id: 'A', displayName: 'A' }] };
      if (expired && u.searchParams.has('token')) return new Response('{}', { status: 410 });
      return { value: (expired ? ['1'] : ['1', '2']).map((id) => mail(id)), '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/A/messages/delta?token=1' };
    });
    const g = new GraphProvider(token, 1, 1);
    const cursor = await g.sync(null, store.sink('u'));
    expired = true;
    await g.sync(cursor, store.sink('u'));
    expect(store.search({}).map((m) => m.id)).toEqual(['u:1']);
  });
  const folders = [{ id: 'A', displayName: '受信トレイ' }, { id: 'B', displayName: '後期' }, { id: 'D', displayName: '下書き' }];
  const mail = (id: string, more = {}) => ({ id, conversationId: 'c', subject: id, body: { contentType: 'html', content: `<p>${id}</p>` }, receivedDateTime: '2026-12-01T00:00:00Z', isRead: false, isDraft: false, parentFolderId: 'A', toRecipients: [], ccRecipients: [], internetMessageId: '<x>', hasAttachments: false, categories: ['課題'], from: { emailAddress: { name: 'Y', address: 'y@u.example' } }, ...more });
  it('syncs each folder, and a move does not lose the message', async () => {
    const store = new Store(':memory:'); store.addAccount('u', 'microsoft', 'me@u.example');
    let round = 1;
    const calls = stub((u) => {
      const p = u.pathname.replace('/v1.0/me', '');
      if (p === '/mailFolders/inbox') return { id: 'A' };
      if (p === '/mailFolders/drafts') return { id: 'D' };
      if (/^\/mailFolders\/[a-z]+$/.test(p)) return new Response('{}', { status: 404 });
      if (p === '/mailFolders') return { value: folders };
      const link = { '@odata.deltaLink': `https://graph.microsoft.com/v1.0/me${p}?token=2` };
      if (p.startsWith('/mailFolders/A')) return { value: round === 1 ? [mail('1'), mail('2'), mail('d', { isDraft: true })] : [{ id: '1', '@removed': {} }, { id: '2', '@removed': {} }], ...link };
      return { value: round === 1 ? [] : [mail('1', { isRead: true })], ...link };
    });
    const g = new GraphProvider(token, 30, 30);
    const cursor = await g.sync(null, store.sink('u'));
    expect(store.search({ role: 'inbox' }).map((m) => m.id).sort()).toEqual(['u:1', 'u:2']);
    expect(store.folders().map((f) => f.id).sort()).toEqual(['A', 'B']);
    round = 2;
    await g.sync(cursor, store.sink('u'));
    expect(store.search({}).map((m) => [m.id, m.folderId, m.unread])).toEqual([['u:1', 'B', false]]);
    expect(calls.every((c) => c.headers.Prefer === 'IdType="ImmutableId"')).toBe(true);
  });
  it('does not take the token to another host', async () => {
    const store = new Store(':memory:'); store.addAccount('u', 'microsoft', 'me@u.example');
    const calls = stub((u) => (u.pathname.endsWith('/mailFolders') ? { value: [], '@odata.nextLink': 'https://evil.example/x' } : { id: 'x' }));
    await expect(new GraphProvider(token, 1, 1).sync(null, store.sink('u'))).rejects.toThrow('Unexpected link');
    expect(calls.some((c) => c.url.includes('evil'))).toBe(false);
  });
  it('does not delete a folder that still has older mail on the server', async () => {
    const calls = stub(() => ({ totalItemCount: 3, childFolderCount: 0 }));
    await expect(new GraphProvider(token, 1, 1).deleteFolder({ id: 'B', name: 'x', role: null })).rejects.toThrow('not empty');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});
