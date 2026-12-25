import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { claudeAsk } from './ai.js';
import { createApp } from './app.js';
import { peerUid } from './peer.js';

process.umask(0o077);
const demo = process.env.INLOOK_DEMO === '1';
if (demo) {
  // Made-up mail in a throwaway folder. Real accounts and settings are not touched.
  const dir = mkdtempSync(join(tmpdir(), 'inlook-demo-'));
  process.env.INLOOK_CONFIG_DIR = join(dir, 'config');
  process.env.INLOOK_STATE_DIR = join(dir, 'state');
}
const { loadConfig, stateDir } = await import('./config.js');
const { OAuth } = await import('./oauth.js');
const { Service } = await import('./service.js');
const { Store } = await import('./store.js');
const { GmailProvider } = await import('./providers/gmail.js');
const { GraphProvider } = await import('./providers/graph.js');
const { DemoProvider } = await import('./providers/demo.js');
type Provider = import('./providers/types.js').Provider;

const config = loadConfig();
if (demo) Object.assign(config, { port: Number(process.env.PORT ?? 8791), origin: `http://127.0.0.1:${process.env.PORT ?? 8791}`, allowedLogins: ['demo'] });
const store = new Store(join(stateDir(), 'mail.db'));
const oauth = new OAuth(config);
const providers = new Map<string, Provider>();
const service = new Service(store, config, (a) => {
  let p = providers.get(a.id);
  if (!p) {
    p = a.type === 'demo' ? new DemoProvider(a.email)
      : a.type === 'google' ? new GmailProvider(oauth.getter(a.id, 'google'), config.historyDays, config.sentHistoryDays)
        : new GraphProvider(oauth.getter(a.id, 'microsoft'), config.historyDays, config.sentHistoryDays);
    providers.set(a.id, p);
  }
  return p;
}, claudeAsk(config.claudePath, config.claudeModel));

if (demo) for (const e of ['me@gmail.example', 'me@university.example']) store.addAccount(e.split(/[@.]/)[1]!, 'demo', e);

const publicDir = relative(process.cwd(), join(dirname(fileURLToPath(import.meta.url)), '../public')) || '.';
const app = createApp(service, oauth, publicDir);
const server = serve({
  port: config.port, hostname: '127.0.0.1',
  // The demo has no tailscale serve in front of it, so it names the visitor itself.
  fetch: (req, env) => {
    const port = (env as { incoming?: { socket: { remotePort?: number } } }).incoming?.socket.remotePort ?? 0;
    if (!demo && process.platform === 'linux' && peerUid(port, config.port) !== 0) return Response.json({ error: 'not_through_tailscale' }, { status: 403 });
    if (demo) { const h = new Headers(req.headers); h.set('Tailscale-User-Login', 'demo'); return app.fetch(new Request(req, { headers: h })); } return app.fetch(req);
  },
}, (i) => console.log(`Inlook${demo ? ' demo' : ''} on http://127.0.0.1:${i.port}`));

const tick = () => void service.sync();
tick();
const timer = setInterval(tick, config.syncSeconds * 1000);
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => {
  clearInterval(timer);
  server.close(() => { store.db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 5000).unref();
});
