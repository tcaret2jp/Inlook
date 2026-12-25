const PATHS = {
  inbox: 'M4 13l2.5-8h11L20 13v6H4zM4 13h5l1 3h4l1-3h5', sent: 'M21 3 10 14M21 3l-7 18-4-7-7-4z', archive: 'M3 5h18v4H3zM5 9v10h14V9M10 13h4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5', spam: 'M12 3l9 16H3zM12 9v5M12 16.5v.2', folder: 'M3 6h6l2 2h10v11H3z',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9L3.500 9.700l5.900-.8z', draft: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4', outbox: 'M12 15V4M8 8l4-4 4 4M4 13v7h16v-7',
  all: 'M3 6h18v13H3zM3 7l9 7 9-7', gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.500v5M9 14.500v5', plus: 'M12 5v14M5 12h14', search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l5 5',
  refresh: 'M20 11a8 8 0 1 0-1 5M20 5v6h-6', menu: 'M4 7h16M4 12h16M4 17h10', back: 'M15 5l-7 7 7 7', close: 'M6 6l12 12M18 6L6 18', reply: 'M9 7l-5 5 5 5M4 12h10a6 6 0 0 1 6 6v1',
  replyAll: 'M12 7l-5 5 5 5M7 7l-5 5 5 5M7 12h8a6 6 0 0 1 6 6v1', forward: 'M15 7l5 5-5 5M20 12H10a6 6 0 0 0-6 6v1', tag: 'M4 4h8l8 8-8 8-8-8zM8.500 8.500v.1', mail: 'M3 6h18v13H3zM3 7l9 7 9-7',
  clip: 'M19 11l-7.500 7.500a4.500 4.500 0 0 1-6.400-6.400L13 4.300a3 3 0 0 1 4.300 4.200l-7.800 7.800a1.400 1.400 0 0 1-2-2L14 7.800', spark: 'M12 3l2 6.500L20.500 12 14 14.500 12 21l-2-6.500L3.500 12 10 9.500zM19 3v4M17 5h4',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.500 9v.1', check: 'M5 12l5 5L19 7', user: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM4 20c1-4 4-5.500 8-5.500s7 1.500 8 5.500', more: 'M6 12v.1M12 12v.1M18 12v.1',
};
const COLORS = ['#3b82c4', '#c9643c', '#4d9a5b', '#a35bb0', '#c79a25', '#3a9d9d', '#c65079', '#7276c9'];
const $ = (s) => document.querySelector(s);

/** Builds an element. Text always goes in as text, so mail content cannot become markup. */
function el(tag, props = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const e = document.createElement(name || 'div');
  if (classes.length) e.className = classes.join(' ');
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'c') e.style.setProperty('--c', v);
    else if (k in e && k !== 'list' && !k.includes('-')) e[k] = v;
    else e.setAttribute(k, v);
  }
  put(e, ...children);
  return e;
}
/** Replaces what is inside an element; lists may be nested and gaps are skipped. */
function put(e, ...children) { e.replaceChildren(...children.flat(Infinity).filter((x) => x !== null && x !== undefined && x !== false)); }
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('class', 'i'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', PATHS[name]); s.append(p);
  return s;
}
const button = (name, label, onclick, cls = '') => el(`button.icon${cls}`, { type: 'button', title: label, 'aria-label': label, onclick }, icon(name));

let toastTimer;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('on');
  // An open dialog covers everything else, so the message has to join it on top.
  t.popover = 'manual'; if (t.matches(':popover-open')) t.hidePopover(); t.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('on'); t.hidePopover(); }, 4000);
}
async function request(url, body) {
  const res = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await res.json();
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`);
  return j;
}
const act = (name, input = {}) => request(`/v1/actions/${name}`, input);
/** Runs something the user started and shows what went wrong. */
const guard = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };

const state = { accounts: [], folders: [], tags: [], drafts: [], outbox: [], view: { title: 'inbox', filter: { folder: 'inbox' } }, rows: [], picked: new Set(), open: null, query: '', more: false };
const colorOf = (accountId) => COLORS[Math.max(0, state.accounts.findIndex((a) => a.id === accountId)) % COLORS.length];
const tagColor = (name) => COLORS[(state.tags.find((t) => t.name === name)?.color ?? 0) + 2 & 7];
const folderLabel = (f) => ({ inbox: '受信', sent: '送信済み', archive: 'アーカイブ', trash: 'ゴミ箱', spam: '迷惑メール' }[f.role] ?? f.name);
const when = (t) => { const d = new Date(t); const now = new Date(); return d.toDateString() === now.toDateString() ? d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
  : d.toLocaleDateString('ja-JP', d.getFullYear() === now.getFullYear() ? { month: 'numeric', day: 'numeric' } : { year: 'numeric', month: 'numeric', day: 'numeric' }); };
const size = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1000)} KB`);
const chip = (name, onremove) => el('span.chip', { c: tagColor(name) }, name, onremove && el('button', { 'aria-label': `${name} を外す`, onclick: onremove }, icon('close')));

async function loadSide() {
  [state.accounts, state.folders, state.tags, state.drafts, state.outbox] = await Promise.all(['list_accounts', 'list_folders', 'list_tags', 'list_drafts', 'list_outbox'].map((n) => act(n)));
  drawSide();
}
function drawSide() {
  const row = (ic, label, key, filter, n, more = {}) => el('button.row', {
    'aria-current': state.view.key === key, onclick: () => go({ key, filter }), ...more,
  }, typeof ic === 'string' ? icon(ic) : ic, el('span.grow.cut', {}, label), n ? el('span.n', {}, n) : null);
  const drop = (fn) => ({
    ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add('drop'); }, ondragleave: (e) => e.currentTarget.classList.remove('drop'),
    ondrop: (e) => { e.preventDefault(); e.currentTarget.classList.remove('drop'); void fn(JSON.parse(e.dataTransfer.getData('text/plain'))); },
  });
  const waiting = state.outbox.filter((o) => ['waiting', 'failed', 'uncertain'].includes(o.status)).length;
  const inbox = state.folders.filter((f) => f.role === 'inbox').reduce((n, f) => n + f.unread, 0);
  const manage = (e, fn) => { e.preventDefault(); fn(); };
  put($('#side'), 
    el('div', {}, row('all', 'すべての受信', 'inbox', { folder: 'inbox' }, inbox), row('star', 'スター', 'star', { starred: true }),
      row('draft', '下書き', 'drafts', null, state.drafts.length, { onclick: showDrafts }), row('outbox', '送信トレイ', 'outbox', null, waiting, { onclick: showOutbox })),
    el('div', {}, el('h2', {}, el('span.grow', {}, 'タグ'), button('plus', 'タグを作る', guard(async () => { const name = prompt('タグ名'); if (name) { await act('create_tag', { name }); await loadSide(); } }))),
      state.tags.map((t) => row(el('i.dot', { c: tagColor(t.name) }), t.name, `tag:${t.name}`, { tag: t.name }, t.unread,
        { ...drop((ids) => change('tag', { ids, add: [t.name] })), oncontextmenu: (e) => manage(e, () => editTag(t)) }))),
    state.accounts.map((a) => el('div', {}, el('h2', {}, el('i.mark', { c: colorOf(a.id) }), el('span.grow.cut', { style: 'padding-left:8px', title: a.email }, a.email),
      a.status !== 'ok' && button('spam', a.error ?? 'エラー', showSettings, '.bad'),
      button('plus', 'フォルダを作る', guard(async () => { const name = prompt('フォルダ名'); if (name) { await act('create_folder', { accountId: a.id, name }); await loadSide(); } }))),
    state.folders.filter((f) => f.accountId === a.id).map((f) => row(f.role ?? 'folder', folderLabel(f), `${a.id}/${f.id}`, { accountId: a.id, folder: f.id }, f.role === 'trash' || f.role === 'spam' || f.role === 'sent' ? 0 : f.unread,
      { ...(f.role === 'sent' ? {} : drop((ids) => change('move', { ids, folder: f.id }))), oncontextmenu: f.role ? null : (e) => manage(e, () => editFolder(a, f)) })))),
    el('div.foot', {}, el('button.row', { onclick: showSettings }, icon('gear'), '設定')));
  for (const r of document.querySelectorAll('#side .row')) r.classList.toggle('on', r.getAttribute('aria-current') === 'true');
}
function sheet(title, ...children) {
  const s = $('#sheet');
  put(s, el('div.pad', {}, el('h2', {}, title, button('close', '閉じる', () => s.close())), ...children));
  if (!s.open) s.showModal();
}
const option = (ic, label, fn, cls = '') => el(`button.row${cls}`, { onclick: guard(async () => { await fn(); }) }, typeof ic === 'string' ? icon(ic) : ic, label);
const editTag = (t) => sheet(t.name,
  option('draft', '名前を変える', async () => { const to = prompt('タグ名', t.name); if (to && to !== t.name) { await act('rename_tag', { from: t.name, to }); $('#sheet').close(); await reload(); } }),
  option('trash', '削除する', async () => { if (confirm(`タグ「${t.name}」を${t.total}件のメールから外して削除します。メールは残ります。`)) { await act('delete_tag', { name: t.name }); $('#sheet').close(); await go({ key: 'inbox', filter: { folder: 'inbox' } }); await loadSide(); } }, '.bad'));
const editFolder = (a, f) => sheet(f.name,
  option('draft', '名前を変える', async () => { const name = prompt('フォルダ名', f.name); if (name && name !== f.name) { await act('rename_folder', { accountId: a.id, folder: f.id, name }); $('#sheet').close(); await reload(); } }),
  option('trash', '削除する', async () => { if (confirm(`空のフォルダ「${f.name}」を削除します。`)) { await act('delete_folder', { accountId: a.id, folder: f.id }); $('#sheet').close(); await go({ key: 'inbox', filter: { folder: 'inbox' } }); await loadSide(); } }, '.bad'));

const PAGE = 60;
const go = guard(async (view) => {
  state.view = view; state.picked.clear(); state.query = ''; $('#search input').value = '';
  document.body.classList.remove('menu', 'reading');
  drawSide(); $('#rows').scrollTop = 0; await loadRows();
});
let loadNo = 0;
async function loadRows(append = false) {
  const no = ++loadNo;
  const rows = await act('search_messages', { ...state.view.filter, ...(state.query ? { query: state.query } : {}), threads: true, limit: append ? PAGE : Math.max(PAGE, state.query ? 0 : Math.min(state.rows.length, 200)), offset: append ? state.rows.length : 0 });
  if (no !== loadNo) return; // a newer request took over
  state.rows = append ? [...state.rows, ...rows] : rows;
  state.more = rows.length >= PAGE;
  drawRows();
}
function drawRows() {
  put($('#rows'), ...state.rows.map((m) => {
    const sent = state.accounts.some((a) => a.email.toLowerCase() === m.from.address.toLowerCase());
    const who = sent ? m.to[0] ?? m.from : m.from;
    const label = who.name || who.address;
    const picked = state.picked.has(m.id);
    return el('li', { className: `${m.unread ? 'unread' : ''} ${state.open === m.id ? 'on' : ''}`, tabIndex: 0, draggable: true, onclick: () => open(m.id), onkeydown: (e) => { if (e.key === 'Enter') void open(m.id); },
      ondragstart: (e) => e.dataTransfer.setData('text/plain', JSON.stringify(picked ? [...state.picked] : [m.id])) },
    el('button.pick', { c: colorOf(m.accountId), role: 'checkbox', 'aria-checked': picked, 'aria-label': `${label} を選択`, onclick: (e) => { e.stopPropagation(); if (picked) state.picked.delete(m.id); else state.picked.add(m.id); drawRows(); } }, picked ? icon('check') : [...label][0] ?? '?'),
    el('div.text', {}, el('div.who.cut', {}, sent ? `→ ${label}` : label), el('div.subj.cut', {}, m.subject || '（件名なし）'), el('div.snip.cut', {}, m.snippet), el('div.chips', {}, m.tags.map((t) => chip(t)))),
    el('div.when', {}, m.attachments.length ? icon('clip') : null, m.starred ? el('span.star', {}, icon('star')) : null, when(m.date)));
  }), ...(state.rows.length ? [] : [el('div.empty', { style: 'height:50vh' }, icon(state.accounts.length ? 'inbox' : 'mail'), state.accounts.length ? null : el('button.primary', { onclick: showSettings }, icon('plus'), 'アカウントを追加'))]));
  const ids = [...state.picked];
  $('#bulk').hidden = !ids.length;
  put($('#bulk'), el('b.grow', {}, ids.length), ...tools(ids));
}
function tools(ids, m) {
  const after = m ? { ids: [m.id] } : { ids };
  return [
    button('archive', 'アーカイブ', () => change('move', { ...after, folder: 'archive' }, true)), button('trash', 'ゴミ箱へ', () => change('move', { ...after, folder: 'trash' }, true)),
    button('spam', '迷惑メール', () => change('move', { ...after, folder: 'spam' }, true)), button('folder', '移動', () => pickFolder(after.ids)), button('tag', 'タグ', () => pickTags(after.ids)),
    button('mail', '未読にする', () => change('mark_read', { ...after, read: false }, true)),
  ];
}
const change = guard(async (name, input, leave) => {
  // The list shows one row per conversation, so a move takes all of it that lies in the same folder.
  if (name === 'move') {
    const threads = await Promise.all(input.ids.map((id) => act('get_thread', { id })));
    input = { ...input, ids: [...new Set(threads.flatMap((t, i) => { const m = t.find((x) => x.id === input.ids[i]); return t.filter((x) => x.folderId === m.folderId).map((x) => x.id); }))] };
  }
  await act(name, input);
  state.picked.clear();
  if (leave) { state.open = null; drawEmpty(); } else if (state.open) await open(state.open);
  await reload();
});
const reload = () => Promise.all([loadSide(), loadRows()]);
function pickFolder(ids) {
  const accounts = new Set(ids.map((id) => id.slice(0, id.indexOf(':'))));
  if (accounts.size > 1) { toast('移動は同じアカウントのメールごとに行えます'); return; }
  const a = [...accounts][0];
  sheet(icon('folder'), state.folders.filter((f) => f.accountId === a && f.role !== 'sent').map((f) => option(f.role ?? 'folder', folderLabel(f), async () => { $('#sheet').close(); await change('move', { ids, folder: f.id }, true); })));
}
function pickTags(ids) {
  const has = new Set(state.rows.concat(thread).filter((m) => ids.includes(m.id)).flatMap((m) => m.tags));
  const put = async (name, on) => { $('#sheet').close(); await change('tag', { ids, [on ? 'remove' : 'add']: [name] }); };
  const input = el('input', { placeholder: '新しいタグ', 'aria-label': '新しいタグ' });
  sheet(icon('tag'), state.tags.map((t) => el('button.row', { onclick: () => put(t.name, has.has(t.name)) }, el('i.dot', { c: tagColor(t.name) }), el('span.grow', {}, t.name), has.has(t.name) ? icon('check') : null)),
    el('form', { onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) void put(input.value.trim(), false); } }, input));
}

let thread = [];
function drawEmpty() { thread = []; document.body.classList.remove('reading'); put($('#reader'), el('div.empty', {}, icon('mail'))); }
const open = guard(async (id) => {
  state.open = id;
  const list = await act('get_thread', { id });
  if (state.open !== id) return;
  thread = list;
  const m = list.find((x) => x.id === id);
  const last = list.at(-1);
  document.body.classList.add('reading');
  put($('#reader'), 
    el('div.bar', {}, button('back', '戻る', () => { state.open = null; drawEmpty(); drawRows(); }, '.back'), ...tools([m.id], m), button('star', 'スター', () => change('star', { ids: [m.id], starred: !m.starred }), m.starred ? '.on' : '')),
    el('h1', {}, m.subject || '（件名なし）'), el('div.chips', {}, m.tags.map((t) => chip(t, () => change('tag', { ids: [m.id], remove: [t] })))),
    ...list.map((x) => article(x, x === last || x.unread || x.id === id)),
    el('div.answer', {}, el('button', { onclick: () => composer({ replyTo: last.id }) }, icon('reply'), '返信'),
      last.to.length + last.cc.length > 1 ? el('button', { onclick: () => composer({ replyTo: last.id, replyAll: true }) }, icon('replyAll'), '全員に') : null,
      el('button', { onclick: () => composer({ forwardOf: last.id }) }, icon('forward'), '転送')));
  $('#reader').scrollTop = 0;
  const unread = list.filter((x) => x.unread).map((x) => x.id);
  if (unread.length) { await act('mark_read', { ids: unread, read: true }); await reload(); } else drawRows();
});
function article(m, expanded) {
  const names = (l) => l.map((a) => a.name || a.address).join(', ');
  const body = el('div', { hidden: !expanded });
  let filled = false;
  const fill = guard(async () => {
    if (filled) return; filled = true;
    const { html } = await request(`/app/html/${encodeURIComponent(m.id)}`);
    body.append(html ? mailFrame(html) : el('div.body', {}, m.text));
    if (m.attachments.length) body.append(el('div.files', {}, m.attachments.map((f) => el('a.file', { href: `/app/file/${encodeURIComponent(m.id)}/${encodeURIComponent(f.id)}${/^image\/|pdf$/.test(f.type) ? '?view=1' : ''}`, target: '_blank', rel: 'noopener' }, icon('clip'), el('span.cut', {}, f.name), el('small', {}, size(f.size))))));
  });
  if (expanded) void fill();
  return el('article', {}, el('header', { onclick: () => { body.hidden = !body.hidden; if (!body.hidden) void fill(); } },
    el('i.mark', { c: colorOf(m.accountId) }), el('div.grow', {}, el('b', { title: m.from.address }, m.from.name || m.from.address), ' ', el('span.to', {}, m.from.name ? m.from.address : ''), el('div.to.cut', {}, `→ ${names([...m.to, ...m.cc])}`)),
    el('span.to', {}, new Date(m.date).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }))), body);
}
/** HTML mail runs in a frame without scripts. Remote images stay off until asked for: they tell the sender the mail was opened. */
function mailFrame(html) {
  const frame = el('iframe', { sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox', referrerPolicy: 'no-referrer', title: 'メール本文' });
  const show = (images) => {
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:${images ? ' https:' : ''}"><meta name="referrer" content="no-referrer"><base target="_blank"><style>body{margin:16px;font:14px/1.6 system-ui,sans-serif;color:#1d2523;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>${html}`;
  };
  const fit = () => { const d = frame.contentDocument?.documentElement; if (d) { frame.style.height = '0'; frame.style.height = `${Math.min(d.scrollHeight + 2, 20000)}px`; } };
  frame.addEventListener('load', () => { fit(); setTimeout(fit, 800); });
  show(false);
  const remote = /(src|background)\s*=\s*["']?\s*https?:|url\(\s*["']?https?:/i.test(html);
  const b = remote && button('image', '画像を表示', () => { show(true); b.remove(); });
  return el('div', {}, b ? el('div', { style: 'padding:0 12px' }, b) : null, frame);
}

const toBase64 = (file) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result.slice(r.result.indexOf(',') + 1)); r.onerror = () => no(r.error); r.readAsDataURL(file); });
const composer = guard(async (start = {}, draft) => {
  if (!state.accounts.length) { await showSettings(); return; }
  const dialog = $('#composer');
  const original = [...thread].find((m) => m.id === (start.replyTo ?? start.forwardOf));
  // The server works out recipients and subject, so an answer starts as a draft.
  let { id, mail } = draft ?? (original ? await act('save_draft', { ...start, body: '' }) : { id: null, mail: { accountId: state.view.filter?.accountId ?? state.accounts[0].id, to: [], cc: [], bcc: [], subject: '', body: '', files: [], replyTo: null, forwardOf: null } });
  const fresh = !draft; let touched = false; let files = null; let busy = false;
  const field = (label, value) => { const input = el('input', { value, 'aria-label': label, autocomplete: 'off' }); return [input, el('label.line', {}, el('span', {}, label), input)]; };
  const [to, toLine] = field('宛先', mail.to.join(', ')); const [cc, ccLine] = field('Cc', mail.cc.join(', ')); const [bcc, bccLine] = field('Bcc', mail.bcc.join(', ')); const [subject, subjectLine] = field('件名', mail.subject);
  ccLine.hidden = !cc.value; bccLine.hidden = !bcc.value;
  const from = el('select', { 'aria-label': '差出人', disabled: !!(mail.replyTo || mail.forwardOf) }, state.accounts.map((a) => el('option', { value: a.id, selected: a.id === mail.accountId }, a.email)));
  const body = el('textarea', { value: mail.body, 'aria-label': '本文' });
  const list = (i) => i.value.split(/[,、;]/).map((s) => s.trim()).filter(Boolean);
  const names = el('div.files', { style: 'padding-top:8px' });
  const drawFiles = () => { put(names, ...(files ?? mail.files).map((f, i) => el('span.file', {}, icon('clip'), el('span.cut', {}, f.name), files && button('close', '外す', () => { files.splice(i, 1); drawFiles(); })))); names.hidden = !names.children.length; };
  drawFiles();
  let saving = Promise.resolve();
  const save = () => (saving = saving.catch(() => {}).then(async () => { ({ id, mail } = await act('save_draft', { ...(id ? { id } : {}), accountId: from.value, to: list(to), cc: list(cc), bcc: list(bcc), subject: subject.value, body: body.value, ...(mail.replyTo && !id ? { replyTo: mail.replyTo } : {}), ...(files ? { files } : {}) })); }));
  const picker = el('input', { type: 'file', multiple: true, hidden: true, onchange: guard(async () => { files = [...(files ?? []), ...await Promise.all([...picker.files].map(async (f) => ({ name: f.name, type: f.type || 'application/octet-stream', data: await toBase64(f) })))]; touched = true; drawFiles(); }) });
  const wish = el('input', { placeholder: mail.replyTo ? 'どう返す？' : '何を伝える？', 'aria-label': 'AIへの指示' });
  const ai = el('div.ai', {}, icon('spark'), wish, button('sent', 'AIで書く', () => write()));
  const write = guard(async () => {
    if (busy) return; busy = true; ai.classList.add('busy');
    try {
      const before = body.value;
      const r = await act('write_with_ai', { request: wish.value, ...(mail.replyTo ? { replyTo: mail.replyTo } : {}), ...(list(to)[0] ? { to: list(to)[0] } : {}), ...(before ? { currentText: before } : {}) });
      body.focus(); body.select();
      // insertText keeps the browser's undo, so the old text is one Ctrl+Z away.
      if (!document.execCommand('insertText', false, r.body)) body.value = r.body;
      if (!subject.value) subject.value = r.subject; wish.value = ''; touched = true;
    } finally { busy = false; ai.classList.remove('busy'); }
  });
  wish.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); void write(); } });
  const close = guard(async () => {
    if (touched) await save(); else if (fresh && id) await act('delete_draft', { id });
    dialog.close(); await loadSide();
  });
  const send = el('button.primary', { type: 'submit' }, icon('sent'), '送信');
  put(dialog, el('form', { oninput: () => { touched = true; }, onsubmit: guard(async (e) => {
    e.preventDefault(); if (busy || send.disabled) return;
    send.disabled = true;
    try {
      if (body.value.includes('✍️') && !confirm('✍️ の箇所が残っています。このまま送りますか？')) return;
      await save();
      const o = await act('request_send', { draftId: id });
      const r = await act('approve_send', { id: o.id });
      dialog.close(); await reload();
      if (r.status === 'sent') toast('送信しました'); else { toast(r.error); await showOutbox(); }
    } finally { send.disabled = false; }
  }) }, el('div.line', {}, from, button('close', '閉じる', close)), el('div', { style: 'display:grid;grid-template-columns:1fr auto;align-items:center' }, toLine, el('button', { type: 'button', onclick: () => { ccLine.hidden = bccLine.hidden = false; } }, 'Cc')), ccLine, bccLine, subjectLine,
  body, original && el('div.to.cut', { style: 'padding:0 16px 8px;color:var(--dim)' }, `${mail.replyTo ? '↩' : '↪'} ${original.from.name || original.from.address}: ${original.text.replace(/\s+/g, ' ').slice(0, 120)}`), names, ai,
  el('div.bar', {}, button('clip', 'ファイルを添付', () => { if (!files && mail.files.length) { if (!confirm('保存済みの添付を選び直します。')) return; files = []; } picker.click(); }), picker, id || draft ? button('trash', '破棄', guard(async () => { if (touched && !confirm('この下書きを破棄しますか？')) return; if (id) await act('delete_draft', { id }); dialog.close(); await loadSide(); })) : null, el('span.grow'), send)));
  dialog.oncancel = (e) => { e.preventDefault(); void close(); };
  dialog.showModal();
  (mail.to.length ? body : to).focus();
});
async function showDrafts() {
  document.body.classList.remove('menu');
  sheet('下書き', state.drafts.length ? state.drafts.map((d) => option('draft', el('span.grow.cut', {}, `${d.mail.to.join(', ') || '…'} — ${d.mail.subject || '（件名なし）'}`), async () => { $('#sheet').close(); await composer({}, d); })) : el('div.empty', { style: 'padding:30px' }, icon('draft')));
}
const STATUS = { waiting: '承認待ち', sending: '送信中', sent: '送信済み', failed: '送れませんでした', uncertain: '送れたか不明（送信済みを確認）', cancelled: '取り消し' };
const showOutbox = guard(async () => {
  document.body.classList.remove('menu');
  await loadSide();
  const card = (o) => el('div.card', {}, el('div.head', {}, el('i.mark', { c: colorOf(o.mail.accountId) }), el('b.grow', {}, o.mail.subject || '（件名なし）'), el(`span${['failed', 'uncertain'].includes(o.status) ? '.bad' : ''}`, {}, STATUS[o.status])),
    el('div', {}, `${state.accounts.find((a) => a.id === o.mail.accountId)?.email ?? '?'} → ${o.mail.to.join(', ')}`), o.mail.cc.length ? el('div', {}, `Cc ${o.mail.cc.join(', ')}`) : null, o.mail.bcc.length ? el('div', {}, `Bcc ${o.mail.bcc.join(', ')}`) : null,
    o.error && o.status !== 'cancelled' ? el('div.bad', {}, o.error) : null,
    o.status === 'waiting' ? [el('pre', {}, o.mail.body), o.original ? el('details', { open: !!o.mail.forwardOf }, el('summary', {}, `${o.mail.forwardOf ? '転送' : '引用'}: ${o.original.from.name || o.original.from.address} — ${o.original.subject}`), el('pre', {}, o.original.text)) : null,
      el('div.files', { style: 'padding:6px 0 10px' }, [...o.mail.files.map((f) => f.name), ...(o.original?.files ?? [])].map((n) => el('span.file', {}, icon('clip'), n))),
      el('div.head', {}, el('button.primary', { onclick: guard(async (e) => { e.currentTarget.disabled = true; const r = await act('approve_send', { id: o.id }); toast(r.status === 'sent' ? '送信しました' : r.error); await reload(); await showOutbox(); }) }, icon('sent'), '送信'),
        button('close', '取り消す', guard(async () => { await act('cancel_send', { id: o.id }); await showOutbox(); })))] : null);
  const shown = [...state.outbox].sort((a, b) => (b.status === 'waiting') - (a.status === 'waiting')).slice(0, 30);
  sheet('送信トレイ', shown.length ? shown.map(card) : el('div.empty', { style: 'padding:30px' }, icon('outbox')));
});
const showSettings = guard(async () => {
  document.body.classList.remove('menu');
  const s = await request('/app/settings');
  const { style } = await act('get_style');
  const NAMES = { google: 'Gmail', microsoft: 'Outlook（Microsoft 365）' };
  const setup = (kind) => {
    const c = s.clients[kind];
    const input = (label, value, more) => { const i = el('input', { value, autocomplete: 'off', ...more }); return [i, el('label.field', {}, el('span', {}, label), i)]; };
    const [cid, cidF] = input('クライアント ID', c.clientId); const [secret, secretF] = input('クライアント シークレット', '', { type: 'password', placeholder: c.hasSecret ? '保存済み' : '' }); const [tenant, tenantF] = input('テナント', c.tenant);
    const signIn = guard(async () => { location.href = (await request(`/app/connect/${kind}`, {})).url; });
    return el('div.card', {}, el('div.head', {}, el('b.grow', {}, NAMES[kind]), c.clientId ? el('button.primary', { onclick: signIn }, icon('user'), 'サインイン') : null),
      el('details', { open: !c.clientId }, el('summary', {}, 'アプリ登録'), el('label.field', {}, el('span', {}, 'リダイレクト URI'), el('code', {}, c.redirectUri)),
        el('form', { onsubmit: guard(async (e) => { e.preventDefault(); await request('/app/settings', { [kind]: { clientId: cid.value, ...(secret.value ? { clientSecret: secret.value } : {}), ...(kind === 'microsoft' ? { tenant: tenant.value } : {}) } }); await showSettings(); }) }, cidF, secretF, kind === 'microsoft' ? tenantF : null, el('button.primary', {}, icon('check'), '保存'))));
  };
  sheet('設定', state.accounts.map((a) => el('div.card', {}, el('div.head', {}, el('i.mark', { c: colorOf(a.id) }), el('b.grow.cut', {}, a.email), button('close', '接続を外す', guard(async () => { if (confirm(`${a.email} をこのアプリから外します。メールはサービス側に残ります。`)) { await request(`/app/disconnect/${a.id}`, {}); state.open = null; drawEmpty(); await reload(); await showSettings(); } }))), a.error ? el('div.bad', {}, a.error) : null)),
    el('h3', {}, 'アカウントを追加'), setup('google'), setup('microsoft'),
    el('h3', {}, 'AI'), el('div.card', {}, el('label.head', {}, el('input', { type: 'checkbox', checked: s.aiSend === 'approve', onchange: guard(async (e) => { await request('/app/settings', { aiSend: e.target.checked ? 'approve' : 'direct' }); }) }), 'AIからの送信は承認してから'),
      el('label.field', {}, el('span', {}, 'MCP'), el('code', {}, s.mcpUrl))),
    el('div.card', {}, el('div.head', {}, el('b.grow', {}, '文体'), el('button.primary', { onclick: guard(async (e) => { const b = e.currentTarget; b.disabled = true; b.classList.add('spin'); try { await act('learn_style'); await showSettings(); } finally { b.disabled = false; b.classList.remove('spin'); } }) }, icon('refresh'), '学習する')), style ? el('pre', {}, style) : null));
});

$('#menu').append(icon('menu')); $('#menu').onclick = (e) => { e.stopPropagation(); document.body.classList.toggle('menu'); };
$('#search span').append(icon('search')); $('#refresh').append(icon('refresh')); $('#new').append(icon('draft'));
$('#new').onclick = () => composer();
$('#refresh').onclick = guard(async () => { $('#refresh').classList.add('spin'); try { await act('sync_now'); await reload(); } finally { $('#refresh').classList.remove('spin'); } });
let typing;
$('#search input').addEventListener('input', (e) => { clearTimeout(typing); typing = setTimeout(guard(async () => { state.query = e.target.value.trim(); await loadRows(); }), 250); });
$('#rows').addEventListener('scroll', (e) => { const r = e.currentTarget; if (state.more && r.scrollTop + r.clientHeight > r.scrollHeight - 300) { state.more = false; void guard(loadRows)(true); } });
document.addEventListener('click', (e) => { if (document.body.classList.contains('menu') && !e.target.closest('#side')) document.body.classList.remove('menu'); });
state.view.key = 'inbox';
drawEmpty();
await guard(reload)();
if (location.hash.startsWith('#error=')) { toast(decodeURIComponent(location.hash.slice(7))); history.replaceState(null, '', '/'); await showSettings(); }
// A redraw would drop what is being dragged or picked, so wait until nothing is.
setInterval(() => { if (!document.hidden && !state.picked.size && $('#rows').scrollTop < 200) void reload().catch(() => {}); }, 30_000);
