import MailComposer from 'nodemailer/lib/mail-composer';
import type { MailContent, Message } from './store.js';

export const isAddress = (s: string) => /^[^\s@<>,;"()]+@[^\s@<>,;"()]+\.[^\s@<>,;"()]+$/.test(s);

/** "Name <a@b.c>" or "a@b.c" → a@b.c */
export function bareAddress(s: string): string {
  const m = /<([^<>]+)>\s*$/.exec(s);
  return (m ? m[1]! : s).trim();
}

export function quote(m: Message): string {
  const when = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Tokyo' }).format(m.date);
  return `${when} ${m.from.name || m.from.address} <${m.from.address}>:\n${m.text.split('\n').map((l) => `> ${l}`).join('\n')}`;
}

export function forwarded(m: Message): string {
  const list = (a: Message['to']) => a.map((x) => (x.name ? `${x.name} <${x.address}>` : x.address)).join(', ');
  return `---------- Forwarded message ----------\nFrom: ${list([m.from])}\nDate: ${new Date(m.date).toISOString()}\nSubject: ${m.subject}\nTo: ${list(m.to)}\n\n${m.text}`;
}

export function buildMime(from: string, mail: MailContent, original: Message | null, extraFiles: { filename: string; contentType: string; content: Buffer }[]): Promise<Buffer> {
  const reply = original && mail.replyTo === original.id;
  const text = original ? `${mail.body}\n\n${reply ? quote(original) : forwarded(original)}\n` : mail.body;
  const node = new MailComposer({
    from, to: mail.to, cc: mail.cc, bcc: mail.bcc, subject: mail.subject, text,
    ...(reply && original.messageId ? { inReplyTo: original.messageId, references: `${original.references} ${original.messageId}`.trim() } : {}),
    attachments: [...mail.files.map((f) => ({ filename: f.name, contentType: f.type, content: Buffer.from(f.data, 'base64') })), ...extraFiles],
    disableFileAccess: true, disableUrlAccess: true,
  }).compile();
  (node as unknown as { keepBcc: boolean }).keepBcc = true; // the provider delivers from this header and removes it
  return new Promise((resolve, reject) => node.build((e: Error | null, b: Buffer) => (e ? reject(e) : resolve(b))));
}
