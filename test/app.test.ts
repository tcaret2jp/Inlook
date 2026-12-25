import { describe, expect, it } from 'vitest';
import { peerUid } from '../src/peer.js';
import { UncertainSendError } from '../src/providers/types.js';
import { setup, ORIGIN } from './helpers.js';

describe('who may come in', () => {
  it('needs an allowed Tailscale login, the right host and no foreign origin', async () => {
    const { app, base } = await setup();
    const get = async (h: Record<string, string>) => (await app.request('/v1/actions', { headers: h })).status;
    expect(await get(base)).toBe(200);
    expect(await get({ Host: base.Host })).toBe(403);
    expect(await get({ ...base, 'Tailscale-User-Login': 'other@example' })).toBe(403);
    expect(await get({ ...base, Host: 'evil.example' })).toBe(403);
    expect(await get({ ...base, Origin: 'https://evil.example' })).toBe(403);
    expect(await get({ ...base, Origin: 'null' })).toBe(403);
  });
  it('guards static files and settings too', async () => {
    const { app, base, page } = await setup();
    expect((await app.request('/index.html', { headers: { Host: base.Host } })).status).toBe(403);
    expect((await app.request('/index.html', { headers: base })).status).toBe(200);
    const post = (h: Record<string, string>) => app.request('/app/settings', { method: 'POST', headers: { ...base, ...h }, body: '{"aiSend":"direct"}' });
    expect((await post({})).status).toBe(403);
    expect((await post(page)).status).toBe(200);
  });
  it('refuses a sign-in answer it did not ask for', async () => {
    const { app, base, store } = await setup();
    const res = await app.request('/oauth/google/callback?state=x&code=y', { headers: base });
    expect(res.headers.get('Location')).toMatch(/^\/#error=/);
    expect(store.accounts()).toHaveLength(2);
  });
});

describe('sending', () => {
  it('waits for the owner, sends once, and sends what was approved', async () => {
    const { act, page, providers } = await setup();
    const d = (await act('save_draft', { replyTo: 'g:m2', body: '了解です！' })).body;
    expect(d.mail).toMatchObject({ to: ['shop@cafe.example'], subject: 'Re: 1月のシフト希望' });
    const o = (await act('request_send', { draftId: d.id })).body;
    expect(o.status).toBe('waiting');
    await act('save_draft', { id: d.id, body: 'changed later' });
    expect((await act('approve_send', { id: o.id })).status).toBe(400); // a program cannot approve
    expect(providers.g!.sent).toHaveLength(0);
    const both = await Promise.all([act('approve_send', { id: o.id }, page), act('approve_send', { id: o.id }, page)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(providers.g!.sent).toHaveLength(1);
    const { mime, threadId } = providers.g!.sent[0]!;
    expect(threadId).toBe('t1');
    expect(mime).toContain('In-Reply-To: <m2@example>');
    expect(mime).not.toContain('changed later');
  });
  it('sends at once only when the owner allowed it', async () => {
    const { act, config, providers } = await setup();
    config.aiSend = 'direct';
    const d = (await act('save_draft', { to: ['a@b.example'], bcc: ['c@d.example'], subject: 'x', body: 'y' })).body;
    expect((await act('request_send', { draftId: d.id })).body.status).toBe('sent');
    expect(providers.g!.sent[0]!.mime).toContain('Bcc: c@d.example');
  });
  it('checks addresses and keeps headers clean', async () => {
    const { act } = await setup();
    expect((await act('save_draft', { to: ['nobody'] })).status).toBe(400);
    expect((await act('save_draft', { to: ['a@b.example'], subject: 'x\r\nBcc: z@z.example' })).status).toBe(400);
  });
  it('replies to all without the owner', async () => {
    const { act } = await setup();
    const d = (await act('save_draft', { replyTo: 'u:m1', replyAll: true, body: '' })).body;
    expect(d.mail.to).toEqual(['yamada@university.example']);
    expect(d.mail.cc).toEqual([]);
  });
});

describe('sending, awkward cases', () => {
  it('does not send a draft twice at the same time, and keeps later edits', async () => {
    const { act, config, providers, store } = await setup();
    config.aiSend = 'direct';
    const d = (await act('save_draft', { to: ['a@b.example'], body: 'one' })).body;
    let release = () => {};
    const real = providers.g!.send.bind(providers.g!);
    providers.g!.send = async (m, t) => { await new Promise<void>((r) => { release = r; }); return real(m, t); };
    const first = act('request_send', { draftId: d.id });
    await new Promise((r) => setTimeout(r, 50));
    expect((await act('request_send', { draftId: d.id })).status).toBe(400);
    await act('save_draft', { id: d.id, body: 'two' });
    release();
    expect((await first).body.status).toBe('sent');
    expect(providers.g!.sent).toHaveLength(1);
    expect(store.drafts()[0]!.mail.body).toBe('two');
  });
  it('does not let a program repeat a send whose outcome is unknown', async () => {
    const { act, config, providers } = await setup();
    config.aiSend = 'direct';
    providers.g!.send = async () => { throw new UncertainSendError('?'); };
    const d = (await act('save_draft', { to: ['a@b.example'], body: 'x' })).body;
    expect((await act('request_send', { draftId: d.id })).body.status).toBe('uncertain');
    expect((await act('request_send', { draftId: d.id })).status).toBe(400);
  });
  it('shows what a forward carries, and keeps an answer on its account', async () => {
    const { act } = await setup();
    const d = (await act('save_draft', { forwardOf: 'u:m1', to: ['a@b.example'], body: '' })).body;
    expect((await act('save_draft', { id: d.id, accountId: 'g' })).status).toBe(400);
    await act('request_send', { draftId: d.id });
    expect((await act('list_outbox')).body[0].original).toMatchObject({ subject: '演習レポートの提出について', files: ['レポート要項.pdf'] });
  });
});

describe('folders and tags', () => {
  it('moves, tags, renames and deletes, here and at the provider', async () => {
    const { act, providers } = await setup();
    await act('move', { ids: ['g:m2', 'u:m1'], folder: 'archive' });
    expect(providers.g!.messages.find((m) => m.id === 'm2')!.folderId).toBe('arc');
    expect((await act('search_messages', { folder: 'archive' })).body).toHaveLength(2);
    await act('tag', { ids: ['g:m2', 'u:m1'], add: ['重要'], remove: ['課題'] });
    expect((await act('search_messages', { tag: '重要' })).body).toHaveLength(2);
    await act('rename_tag', { from: '重要', to: '急ぎ' });
    expect(providers.u!.messages.find((m) => m.id === 'm1')!.tags).toEqual(['急ぎ']);
    await act('delete_tag', { name: '急ぎ' });
    expect((await act('list_tags')).body.map((t: any) => t.name)).not.toContain('急ぎ');
    const f = (await act('create_folder', { accountId: 'u', name: '後期' })).body;
    await act('move', { ids: ['u:m3'], folder: '後期' });
    expect((await act('delete_folder', { accountId: 'u', folder: f.id })).status).toBe(400);
    await act('move', { ids: ['u:m3'], folder: 'inbox' });
    expect((await act('delete_folder', { accountId: 'u', folder: f.id })).status).toBe(200);
    expect((await act('delete_folder', { accountId: 'u', folder: 'inbox' })).status).toBe(400);
  });
  it('finds short Japanese words, leaves out trash, and takes % literally', async () => {
    const { act } = await setup();
    expect((await act('search_messages', { query: '締切' })).body).toHaveLength(1);
    expect((await act('search_messages', { query: '%' })).body).toHaveLength(0);
    await act('move', { ids: ['u:m1'], folder: 'trash' });
    expect((await act('search_messages', { query: '締切' })).body).toHaveLength(0);
    expect((await act('search_messages', { query: '締切', folder: 'trash' })).body).toHaveLength(1);
  });
  it('drops a disconnected account with its mail', async () => {
    const { app, base, page, store } = await setup();
    await app.request('/app/disconnect/u', { method: 'POST', headers: { ...base, ...page } });
    expect(store.search({}).every((m) => m.accountId === 'g')).toBe(true);
  });
});

describe('MCP', () => {
  it('offers every action but approval', async () => {
    const { app, base } = await setup();
    const rpc = async (method: string, params: unknown) => {
      const res = await app.request('/mcp', { method: 'POST', headers: { ...base, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      return (await res.json()) as any;
    };
    const names = (await rpc('tools/list', {})).result.tools.map((t: any) => t.name);
    expect(names).toContain('request_send');
    expect(names).not.toContain('approve_send');
    const r = await rpc('tools/call', { name: 'search_messages', arguments: { tag: '課題' } });
    expect(JSON.parse(r.result.content[0].text).length).toBeGreaterThan(0);
    expect((await rpc('tools/call', { name: 'get_message', arguments: { id: 'nope' } })).result.isError).toBe(true);
  });
});

it('gives the AI the owner\'s mail to the same person first', async () => {
  let seen: any;
  const { act } = await setup(async (_s, p) => { seen = JSON.parse(p); return { subject: '', body: '返事' }; });
  expect((await act('write_with_ai', { request: '行けます', replyTo: 'g:m2' })).body.body).toBe('返事');
  expect(seen.recipient).toBe('shop@cafe.example');
  expect(seen.owner_mails[0]).toMatchObject({ to_same_person: true });
  expect(seen.owner_mails[0].text).toContain('17日と18日');
  expect(ORIGIN).toBeTruthy();
});

it('finds who is at the other end of a connection', () => {
  const table = 'head\n 0: 0100007F:2256 0100007F:C350 01 0:0 0:0 0 1000 0 1\n 1: 0100007F:C350 0100007F:2256 01 0:0 0:0 0 0 0 2\n';
  expect(peerUid(50000, 8790, table)).toBe(0);
  expect(peerUid(8790, 50000, table)).toBe(1000);
  expect(peerUid(1, 8790, table)).toBeNull();
});
