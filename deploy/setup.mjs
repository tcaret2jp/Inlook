// Writes the config, publishes the app on the tailnet, and starts it as a user service.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '../dist/config.js';

const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' });
const HTTPS_PORT = '8443';
const status = JSON.parse(run('tailscale', 'status', '--json'));
const config = loadConfig();
const login = process.argv[2] ?? config.allowedLogins[0];
if (!login) { console.error('Name the Tailscale login that may use Inlook: npm run setup -- you@example.com'); process.exit(1); }
config.allowedLogins = [login];
config.origin = `https://${status.Self.DNSName.replace(/\.$/, '')}:${HTTPS_PORT}`;
const target = `http://127.0.0.1:${config.port}`;
const web = JSON.parse(run('tailscale', 'serve', 'status', '--json')).Web ?? {};
const taken = Object.entries(web).find(([host, w]) => host.endsWith(`:${HTTPS_PORT}`) && Object.values(w.Handlers ?? {}).some((h) => h.Proxy !== target));
if (taken) { console.error(`Port ${HTTPS_PORT} already publishes something else.`); process.exit(1); }
saveConfig(config);
run('tailscale', 'serve', '--bg', `--https=${HTTPS_PORT}`, target);

const dir = join(dirname(fileURLToPath(import.meta.url)), '..');
const units = join(homedir(), '.config/systemd/user');
mkdirSync(units, { recursive: true });
writeFileSync(join(units, 'inlook.service'), readFileSync(join(dir, 'deploy/inlook.service'), 'utf8').replace('@DIR@', dir).replace('@NODE@', process.execPath));
run('systemctl', '--user', 'daemon-reload');
run('systemctl', '--user', 'enable', 'inlook.service');
run('systemctl', '--user', 'restart', 'inlook.service');
console.log(`Inlook is at ${config.origin}`);
