import { randomUUID } from 'node:crypto';
import { startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  OAuthClientInformationFullSchema, OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema, OAuthTokensSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { CliError } from '../cli/errors.js';
import { browserAuthorization } from './hosted-browser.js';
import { HostedStore, type HostedGrant } from './hosted-store.js';
import type { TokenData } from './oauth.js';

interface LoginOptions {
  readOnly?: boolean;
  scopes?: string[];
}

const loginHint = 'Run `mediagraph auth login` or set MEDIAGRAPH_MCP_ACCESS_TOKEN.';
const envHint = 'Unset MEDIAGRAPH_MCP_ACCESS_TOKEN to manage an interactive login.';
const bearerPattern = /^[a-zA-Z0-9._~+\/-]+=*$/;
const entityScope = /^(?!mcp:)[a-z][a-z0-9_]*:(read|write)$/;

function configuredResource(): string {
  const raw = process.env.MEDIAGRAPH_MCP_URL ?? 'https://mediagraph.io/mcp';
  if (URL.canParse(raw)) {
    const url = new URL(raw);
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
    if ((url.protocol === 'https:' || (loopback && url.protocol === 'http:')) &&
        url.href === url.origin + '/mcp') return url.href;
  }
  throw new CliError('CONFIG_ERROR', 'MEDIAGRAPH_MCP_URL must be an HTTPS /mcp URL without credentials, query or fragment. HTTP is allowed on loopback.');
}

// Use only Mediagraph's known routes on the configured origin. Provider errors
// and redirects can contain credentials, so never print responses or follow them.
async function oauthJson(origin: string, path: string, body?: URLSearchParams | string): Promise<unknown> {
  try {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...(typeof body === 'string' && { 'Content-Type': 'application/json' }) },
      body, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) await response.body?.cancel();
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      throw new CliError('RATE_LIMITED', 'Mediagraph OAuth rate limit reached.',
        Number.isFinite(seconds) && seconds > 0 ? `Retry after ${seconds} seconds.` : 'Wait before retrying.');
    }
    if (!response.ok) {
      if (response.status >= 500) throw new CliError('NETWORK', 'Mediagraph OAuth is unavailable.');
      throw new CliError('AUTH_REQUIRED', `Mediagraph rejected the OAuth request (HTTP ${response.status}).`, loginHint);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('NETWORK', 'Unable to complete Mediagraph OAuth. Check connectivity and MEDIAGRAPH_MCP_URL.');
  }
}

async function discover(resource: URL) {
  const { origin } = resource;
  const info = OAuthProtectedResourceMetadataSchema.safeParse(await oauthJson(origin, '/.well-known/oauth-protected-resource/mcp'));
  if (!info.success || info.data.resource !== resource.href || !info.data.authorization_servers?.includes(origin)) {
    throw new CliError('CONFIG_ERROR', 'Mediagraph OAuth discovery did not match the configured MCP resource.');
  }
  const auth = OAuthMetadataSchema.safeParse(await oauthJson(origin, '/.well-known/oauth-authorization-server'));
  if (!auth.success || auth.data.issuer !== origin ||
      auth.data.authorization_endpoint !== origin + '/oauth/authorize' ||
      auth.data.token_endpoint !== origin + '/oauth/token' ||
      auth.data.registration_endpoint !== origin + '/oauth/register' ||
      !auth.data.response_types_supported.includes('code') ||
      !auth.data.code_challenge_methods_supported?.includes('S256') ||
      !auth.data.token_endpoint_auth_methods_supported?.includes('none')) {
    throw new CliError('CONFIG_ERROR', 'Mediagraph OAuth discovery did not offer a compatible public connector on this origin.',
      'Check MEDIAGRAPH_MCP_URL and whether automatic registration is enabled.');
  }
  return auth.data;
}

function requestedScopes(options: LoginOptions, supported: string[]): string[] | undefined {
  if (options.readOnly && options.scopes) throw new CliError('BAD_ARGS', 'Use either --read-only or --scope.');
  if (options.readOnly) {
    const reads = supported.filter(scope => entityScope.test(scope) && scope.endsWith(':read'));
    if (!reads.length) throw new CliError('CONFIG_ERROR', 'Mediagraph did not advertise any read-only entity permissions.');
    return reads;
  }
  if (!options.scopes) return undefined;
  if (!options.scopes.length || options.scopes.some(s => !entityScope.test(s) || !supported.includes(s))) {
    throw new CliError('BAD_ARGS', 'Use supported entity permissions with --scope, such as asset:read,tag:write.');
  }
  return [...new Set(options.scopes)];
}

function parseTokens(raw: unknown, allowed?: string[], previous?: TokenData): TokenData {
  const parsed = OAuthTokensSchema.safeParse(raw);
  const invalid = new CliError('AUTH_REQUIRED', 'Mediagraph returned an invalid OAuth grant.', loginHint);
  if (!parsed.success) throw invalid;
  const { access_token, token_type, expires_in, refresh_token, scope = previous?.scope } = parsed.data;
  if (!bearerPattern.test(access_token) || token_type.toLowerCase() !== 'bearer' ||
      !expires_in || !Number.isSafeInteger(expires_in) || expires_in < 0 ||
      !scope?.trim() || (refresh_token !== undefined && !refresh_token)) throw invalid;

  // A write grant may be narrowed to the matching read during consent.
  for (const s of scope.trim().split(/\s+/)) {
    if (!entityScope.test(s) || (allowed && !allowed.includes(s) &&
        !allowed.includes(s.replace(/:read$/, ':write')))) throw invalid;
  }
  return {
    access_token, token_type, expires_in, expires_at: Date.now() + expires_in * 1000,
    refresh_token: refresh_token ?? previous?.refresh_token, scope,
  };
}

export class HostedAuth {
  private readonly resource = configuredResource();
  private readonly store = new HostedStore(this.resource);
  private readonly supplied = process.env.MEDIAGRAPH_MCP_ACCESS_TOKEN;
  private loginId?: string;

  constructor() {
    if (this.supplied !== undefined && !bearerPattern.test(this.supplied)) {
      throw new CliError('CONFIG_ERROR', 'MEDIAGRAPH_MCP_ACCESS_TOKEN must be a nonempty bearer token.');
    }
  }

  get endpoint(): URL { return new URL(this.resource); }

  async login(options: LoginOptions = {}): Promise<void> {
    if (this.supplied) throw new CliError('CONFIG_ERROR', 'An environment token is active.', envHint);
    const resource = this.endpoint;
    const metadata = await discover(resource);
    const scopes = requestedScopes(options, metadata.scopes_supported ?? []);
    const scope = scopes?.join(' ');
    const previous = this.store.load();
    const auth = await browserAuthorization(async (redirectUri, state) => {
      // Reuse the public app when possible. Transfers belong to the app as
      // well as the member. Each authorization still needs fresh consent.
      const clientId = previous?.redirectUri === redirectUri ? previous.clientId :
        await registerClient(resource.origin, redirectUri);
      const request = await startAuthorization(resource.origin, {
        metadata, clientInformation: { client_id: clientId }, redirectUrl: redirectUri, state, scope, resource,
      });
      return { ...request, clientId };
    }, previous ? Number(new URL(previous.redirectUri).port) : undefined);

    const raw = await oauthJson(resource.origin, '/oauth/token', new URLSearchParams({
      grant_type: 'authorization_code', client_id: auth.clientId, resource: this.resource,
      redirect_uri: auth.redirectUri, code: auth.code, code_verifier: auth.codeVerifier,
    }));
    const grant = {
      resource: this.resource, clientId: auth.clientId, redirectUri: auth.redirectUri,
      loginId: randomUUID(), tokens: parseTokens(raw, scopes),
    };
    await this.store.exclusive(async () => this.store.save(grant));
    this.loginId = grant.loginId;
  }

  private currentGrant(): HostedGrant {
    const grant = this.store.load();
    if (!grant) throw new CliError('AUTH_REQUIRED', 'No hosted Mediagraph login is available.', loginHint);
    // A running upload or proxy must never switch organizations after a new login.
    if (this.loginId && grant.loginId !== this.loginId) {
      throw new CliError('AUTH_REQUIRED', 'The Mediagraph login changed. Restart this command after confirming the organization.');
    }
    this.loginId = grant.loginId;
    return grant;
  }

  async accessToken(): Promise<string> {
    if (this.supplied) return this.supplied;
    const { tokens } = this.currentGrant();
    if (!needsRefresh(tokens)) return tokens.access_token;
    return this.store.exclusive(async () => {
      const grant = this.currentGrant();
      const current = grant.tokens;
      if (!needsRefresh(current)) return current.access_token;
      if (!current.refresh_token) throw new CliError('AUTH_REQUIRED', 'The Mediagraph login expired.', loginHint);
      const raw = await oauthJson(this.endpoint.origin, '/oauth/token', new URLSearchParams({
        grant_type: 'refresh_token', client_id: grant.clientId, resource: this.resource, refresh_token: current.refresh_token,
      }));
      const replacement = parseTokens(raw, current.scope?.split(/\s+/), current);
      // A suspended process can outlive the lock's stale timeout.
      this.currentGrant();
      this.store.save({ ...grant, tokens: replacement });
      return replacement.access_token;
    });
  }

  status() {
    const endpoint = this.resource;
    if (this.supplied) return { endpoint, authenticated: true, mode: 'env' };
    const grant = this.store.load();
    if (!grant) return { endpoint, authenticated: false };
    const { tokens } = grant;
    const remaining = tokens.expires_at - Date.now();
    return {
      endpoint, authenticated: remaining > 0, mode: 'oauth',
      token: { expired: remaining <= 0, expiresInMinutes: Math.ceil(remaining / 60000), hasRefresh: !!tokens.refresh_token },
      scopes: { list: tokens.scope?.trim().split(/\s+/) },
    };
  }

  isConfigured(): boolean {
    const status = this.status();
    return status.authenticated || !!status.token?.hasRefresh;
  }

  async logout(): Promise<void> {
    if (this.supplied) throw new CliError('CONFIG_ERROR', 'An environment token is active.', envHint);
    await this.store.exclusive(async () => this.store.clear());
    this.loginId = undefined;
  }
}

async function registerClient(origin: string, redirectUri: string): Promise<string> {
  const registration = OAuthClientInformationFullSchema.safeParse(await oauthJson(origin, '/oauth/register',
    JSON.stringify({
      client_name: 'Mediagraph CLI', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    })));
  if (!registration.success || !registration.data.client_id || registration.data.client_secret !== undefined ||
      registration.data.token_endpoint_auth_method !== 'none' || registration.data.redirect_uris.length !== 1 ||
      registration.data.redirect_uris[0] !== redirectUri) {
    throw new CliError('CONFIG_ERROR', 'Mediagraph returned an invalid public client registration.');
  }
  return registration.data.client_id;
}

function needsRefresh(tokens: TokenData): boolean {
  const margin = tokens.refresh_token ? Math.min(60_000, tokens.expires_in * 100) : 0;
  return Date.now() + margin >= tokens.expires_at;
}
