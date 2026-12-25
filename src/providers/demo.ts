import type { Folder, Provider, RemoteMessage, Sink } from './types.js';

/** An account in memory with made-up mail, for the demo and the tests. */
export class DemoProvider implements Provider {
  readonly type = 'demo' as const;
  readonly maxMessageBytes = 1_000_000;
  readonly sent: { mime: string; threadId: string | null }[] = [];
  messages: RemoteMessage[];
  folders: Folder[] = [
    { id: 'in', name: 'Inbox', role: 'inbox' }, { id: 'out', name: 'Sent', role: 'sent' }, { id: 'arc', name: 'Archive', role: 'archive' },
    { id: 'spam', name: 'Spam', role: 'spam' }, { id: 'bin', name: 'Trash', role: 'trash' }, { id: 'f1', name: '予約・購入', role: null },
  ];

  constructor(readonly email: string) {
    const school = email.includes('university');
    const me = { name: '自分', address: email };
    const h = 3_600_000;
    const make = (n: number, thread: string, from: { name: string; address: string }, subject: string, text: string, more: Partial<RemoteMessage> = {}): RemoteMessage => ({
      id: `m${n}`, threadId: thread, folderId: 'in', tags: [], from, to: [me], cc: [], subject, text, html: null, date: Date.now() - n * 5 * h,
      unread: false, starred: false, messageId: `<m${n}@example>`, references: '', attachments: [], ...more,
    });
    this.messages = school ? [
      make(1, 't1', { name: '山田 花子', address: 'yamada@university.example' }, '演習レポートの提出について', '1年の皆さん\n\n演習レポートの締切は1月8日(金)17時です。\nPDFで提出してください。\n\n山田', { unread: true, tags: ['課題'], attachments: [{ id: 'a1', name: 'レポート要項.pdf', type: 'application/pdf', size: 182_000 }] }),
      make(3, 't2', { name: '学生課', address: 'gakusei@university.example' }, '冬季休業中の窓口について', '12月26日から1月3日まで窓口を閉めます。', { tags: ['お知らせ'] }),
      make(6, 't3', { name: '佐藤 健', address: 'sato@university.example' }, 'グループ発表の分担', 'スライドの後半をお願いできますか？', { starred: true, tags: ['課題'] }),
      make(5, 't3', me, 'Re: グループ発表の分担', '佐藤さん\n\nお疲れさまです。\n後半、引き受けます！\n明日の夜までに一度共有しますね。\n\nよろしくお願いします。', { folderId: 'out', to: [{ name: '佐藤 健', address: 'sato@university.example' }] }),
    ] : [
      make(2, 't1', { name: '喫茶みどり', address: 'shop@cafe.example' }, '1月のシフト希望', 'お疲れさまです。\n1月前半の希望を27日までに送ってください。', { unread: true, tags: ['バイト'] }),
      make(4, 't2', { name: 'Trainline Demo', address: 'news@rail.example' }, 'ご予約の確認', 'ご予約ありがとうございます。', { folderId: 'f1', html: '<style>p{color:#234}</style><h2>ご予約の確認</h2><p>1月4日 10:05発</p><img src="https://example.com/track.png"><script>parent.document.title="broken"</script>' }),
      make(7, 't4', { name: '中村 葵', address: 'aoi@friends.example' }, '年末の予定', '30日、空いてる？', { tags: ['友だち'] }),
      make(8, 't5', me, '12月のシフト希望', '店長\n\nお疲れさまです。\n12月後半の希望をお送りします。\n17日と18日は18時から入れます！\n\nよろしくお願いいたします。', { folderId: 'out', to: [{ name: '喫茶みどり', address: 'shop@cafe.example' }] }),
    ];
  }

  async sync(_cursor: string | null, sink: Sink): Promise<string> {
    sink.folders(this.folders);
    sink.upsert(this.messages);
    sink.keepOnly(new Set(this.messages.map((m) => m.id)));
    return 'demo';
  }
  private each(ids: string[], fn: (m: RemoteMessage) => void) { this.messages.filter((m) => ids.includes(m.id)).forEach(fn); }
  async setFlags(ids: string[], f: { unread?: boolean; starred?: boolean }) { this.each(ids, (m) => Object.assign(m, JSON.parse(JSON.stringify(f)))); }
  async move(ids: string[], folder: Folder) { this.each(ids, (m) => { m.folderId = folder.id; }); }
  async changeTags(list: { id: string }[], add: string[], remove: string[]) {
    this.each(list.map((m) => m.id), (m) => { m.tags = [...new Set([...m.tags, ...add])].filter((t) => !remove.includes(t)); });
  }
  async createFolder(name: string) { const f = { id: `f${Date.now()}`, name, role: null }; this.folders.push(f); return f; }
  async renameFolder(folder: Folder, name: string) { const f = this.folders.find((x) => x.id === folder.id); if (f) f.name = name; }
  async deleteFolder(folder: Folder) { this.folders = this.folders.filter((f) => f.id !== folder.id); }
  async renameTag(from: string, to: string | null, tagged: { id: string }[]) { await this.changeTags(tagged, to ? [to] : [], [from]); }
  async attachment() { return Buffer.from('demo attachment'); }
  async send(mime: Buffer, threadId: string | null) { this.sent.push({ mime: mime.toString(), threadId }); }
}
