import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface OAuthClient {
  clientId: string;
  clientSecret?: string;
  /** Microsoft only: directory (tenant) id or domain. */
  tenant?: string;
}

export interface Config {
  /** Port on 127.0.0.1. `tailscale serve` proxies to it. */
  port: number;
  /** The https origin that `tailscale serve` publishes, for example https://pi.example.ts.net:8443 */
  origin: string;
  /** Tailscale logins that may use the app. Empty means nobody. */
  allowedLogins: string[];
  /** "approve": mail an AI wants to send waits for the owner. "direct": it is sent at once. */
  aiSend: 'approve' | 'direct';
  syncSeconds: number;
  /** How far back the first sync reads. Sent mail goes back further, for the writing style. */
  historyDays: number;
  sentHistoryDays: number;
  claudePath: string;
  claudeModel: string;
  google?: OAuthClient;
  microsoft?: OAuthClient;
}

const DEFAULTS: Config = {
  port: 8790,
  origin: '',
  allowedLogins: [],
  aiSend: 'approve',
  syncSeconds: 60,
  historyDays: 180,
  sentHistoryDays: 730,
  claudePath: join(homedir(), '.local/bin/claude'),
  claudeModel: 'claude-sonnet-5-6',
};

export const configDir = () => process.env.INLOOK_CONFIG_DIR ?? join(homedir(), '.config/inlook');
export const stateDir = () => process.env.INLOOK_STATE_DIR ?? join(homedir(), '.local/state/inlook');

/** Writes through a temporary file, readable by the owner only. */
export function writePrivate(path: string, data: string): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function loadConfig(): Config {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const path = join(configDir(), 'config.json');
  const saved = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Partial<Config>) : {};
  return { ...DEFAULTS, ...saved };
}

export function saveConfig(config: Config): void {
  writePrivate(join(configDir(), 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
}
