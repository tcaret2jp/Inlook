import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir, writePrivate, type Config, type OAuthClient } from './config.js';
import type { GetToken } from './providers/http.js';

export type OAuthKind = 'google' | 'microsoft';
interface Tokens { access: string; refresh: string; expires: number }

/** The owner has to sign in again. */
export class SignInError extends Error {}

const SCOPES: Record<OAuthKind, string> = {
  google: 'https://www.googleapis.com/auth/gmail.modify',
  microsoft: 'offline_access https://graph.microsoft.com/User.Read https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send',
};

function endpoints(kind: OAuthKind, client: OAuthClient): { authorize: string; token: string } {
  if (kind === 'google') return { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' };
  const base = `https://login.microsoftonline.com/${encodeURIComponent(client.tenant || 'organizations')}/oauth2/v2.0`;
  return { authorize: `${base}/authorize`, token: `${base}/token` };
}

export class OAuth {
  private pending = new Map<string, { kind: OAuthKind; verifier: string; login: string; expires: number }>();
  private tokens: Record<string, Tokens>;
  private refreshing = new Map<string, Promise<string>>();
  private path = join(stateDir(), 'tokens.json');

  constructor(private config: Config) {
    this.tokens = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, Tokens>) : {};
  }

  redirectUri(kind: OAuthKind): string { return `${this.config.origin}/oauth/${kind}/callback`; }

  private client(kind: OAuthKind): OAuthClient {
    const c = this.config[kind];
    if (!c?.clientId) throw new Error(`No ${kind} client is set up`);
    return c;
  }

  /** The address of the provider's sign-in page. */
  start(kind: OAuthKind, login: string): string {
    const client = this.client(kind);
    for (const [k, p] of this.pending) if (p.expires < Date.now()) this.pending.delete(k);
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(48).toString('base64url');
    this.pending.set(state, { kind, verifier, login, expires: Date.now() + 600_000 });
    const q = new URLSearchParams({
      client_id: client.clientId, redirect_uri: this.redirectUri(kind), response_type: 'code', scope: SCOPES[kind], state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(kind === 'google' ? { access_type: 'offline', prompt: 'consent select_account' } : { prompt: 'select_account' }),
    });
    return `${endpoints(kind, client).authorize}?${q}`;
  }

  /** Trades the code for tokens. The caller saves them once it knows whose they are. */
  async finish(kind: OAuthKind, state: string, code: string, login: string): Promise<Tokens> {
    const p = this.pending.get(state);
    this.pending.delete(state);
    if (!p || p.kind !== kind || p.login !== login || p.expires < Date.now()) throw new Error('This sign-in has expired. Start again.');
    const t = await this.exchange(kind, { grant_type: 'authorization_code', code, redirect_uri: this.redirectUri(kind), code_verifier: p.verifier });
    if (!t.refresh) throw new Error('The provider gave no lasting access');
    return t;
  }

  private async exchange(kind: OAuthKind, params: Record<string, string>): Promise<Tokens> {
    const client = this.client(kind);
    const res = await fetch(endpoints(kind, client).token, {
      method: 'POST', signal: AbortSignal.timeout(30_000),
      body: new URLSearchParams({ client_id: client.clientId, ...(client.clientSecret ? { client_secret: client.clientSecret } : {}), ...params }),
    });
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!res.ok || !j.access_token) {
      const message = (j.error_description ?? j.error ?? `HTTP ${res.status}`).split('\n')[0]!.slice(0, 300);
      if (j.error === 'invalid_grant' || j.error === 'interaction_required') throw new SignInError(message);
      throw new Error(message);
    }
    return { access: j.access_token, refresh: j.refresh_token ?? '', expires: Date.now() + (j.expires_in ?? 3600) * 1000 };
  }

  save(accountId: string, t: Tokens): void { this.tokens[accountId] = t; writePrivate(this.path, JSON.stringify(this.tokens)); }
  forget(accountId: string): void { delete this.tokens[accountId]; writePrivate(this.path, JSON.stringify(this.tokens)); }

  getter(accountId: string, kind: OAuthKind): GetToken {
    return async (force = false) => {
      const t = this.tokens[accountId];
      if (!t) throw new SignInError('Not signed in');
      if (!force && t.expires > Date.now() + 60_000) return t.access;
      let running = this.refreshing.get(accountId);
      if (!running) {
        running = this.exchange(kind, { grant_type: 'refresh_token', refresh_token: t.refresh }).then((n) => {
          // Disconnected meanwhile? Then the new tokens must not come back.
          if (this.tokens[accountId]) this.save(accountId, { ...n, refresh: n.refresh || t.refresh });
          return n.access;
        }).finally(() => this.refreshing.delete(accountId));
        this.refreshing.set(accountId, running);
      }
      return running;
    };
  }
}
