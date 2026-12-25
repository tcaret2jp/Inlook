import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.INLOOK_CONFIG_DIR = process.env.INLOOK_STATE_DIR = mkdtempSync(join(tmpdir(), 'inlook-test-'));
import { loadConfig } from '../src/config.js';
import { OAuth } from '../src/oauth.js';
import { DemoProvider } from '../src/providers/demo.js';
import { Service } from '../src/service.js';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';
import type { Ask } from '../src/ai.js';

export const ORIGIN = 'https://pi.example.ts.net:8443';
export async function setup(ask: Ask = async () => ({ subject: '', body: 'ok' })) {
  const config = { ...loadConfig(), origin: ORIGIN, allowedLogins: ['me@example'], aiSend: 'approve' as const };
  const store = new Store(':memory:');
  const providers: Record<string, DemoProvider> = { g: new DemoProvider('me@gmail.example'), u: new DemoProvider('me@university.example') };
  store.addAccount('g', 'demo', 'me@gmail.example');
  store.addAccount('u', 'demo', 'me@university.example');
  const service = new Service(store, config, (a) => providers[a.id]!, ask);
  await service.sync();
  const app = createApp(service, new OAuth(config), './public');
  const base = { Host: 'pi.example.ts.net:8443', 'Tailscale-User-Login': 'me@example' };
  const page = { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' };
  const act = async (name: string, input: unknown = {}, headers: Record<string, string> = {}) => {
    const res = await app.request(`/v1/actions/${name}`, { method: 'POST', headers: { ...base, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) });
    return { status: res.status, body: (await res.json()) as any };
  };
  return { config, store, providers, service, app, base, page, act };
}
