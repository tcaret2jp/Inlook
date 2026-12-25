const SKIP = new Set(['style', 'script', 'head', 'title', 'template', 'noscript']);
const BREAK = new Set(['br', 'p', 'div', 'tr', 'li', 'table', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr']);
const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', yen: '¥', middot: '·', bull: '•',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, name: string) => {
    if (name[0] === '#') {
      const code = name[1]?.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
    }
    return ENTITIES[name.toLowerCase()] ?? all;
  });
}

/** One forward pass, so hostile markup cannot make it slow. The result is text, never HTML. */
export function htmlToText(html: string): string {
  const lower = html.toLowerCase();
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) { out += html.slice(i); break; }
    out += html.slice(i, lt).replace(/\s+/g, ' ');
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      if (end < 0) break;
      i = end + 3;
      continue;
    }
    const gt = html.indexOf('>', lt);
    if (gt < 0) break;
    const m = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(lt, Math.min(gt + 1, lt + 20)));
    i = gt + 1;
    if (!m) continue;
    const tag = m[2]!;
    if (!m[1] && SKIP.has(tag)) {
      const close = lower.indexOf(`</${tag}`, i);
      if (close < 0) break;
      const end = html.indexOf('>', close);
      if (end < 0) break;
      i = end + 1;
    } else if (BREAK.has(tag)) out += '\n';
    else if (tag === 'td' || tag === 'th') out += ' ';
  }
  return tidy(decodeEntities(out));
}

export function tidy(s: string): string {
  return s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const QUOTE_START = [
  /^-{2,}\s*(original message|元のメッセージ|forwarded message|転送)/i,
  /^on .{5,200} wrote:\s*$/i,
  /^\d{4}年\d{1,2}月\d{1,2}日.{0,200}[:：]\s*$/,
  /^\d{4}[/-]\d{1,2}[/-]\d{1,2}.{0,200}<[^<>]+@[^<>]+>.{0,20}[:：]?\s*$/,
  /^_{10,}\s*$/,
  /^(from|差出人)\s*[:：]\s.+/i,
];

/** The part the author wrote: everything before the quoted mail. */
export function stripQuoted(text: string): string {
  const lines = text.split('\n');
  const cut = lines.findIndex((l) => QUOTE_START.some((re) => re.test(l.trim().slice(0, 300))));
  return tidy((cut < 0 ? lines : lines.slice(0, cut)).filter((l) => !l.startsWith('>')).join('\n'));
}
