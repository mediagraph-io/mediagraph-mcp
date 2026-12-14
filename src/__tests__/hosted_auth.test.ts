import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HostedAuth } from '../auth/hosted.js';
import { HostedStore } from '../auth/hosted-store.js';
import { runHostedAuth } from '../cli/hosted.js';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const origin = 'https://oauth.example.test';
const resource = origin + '/mcp';
const credentials = { client_id: 'configured-id', client_secret: 'synthetic-secret' };
const localFetch = globalThis.fetch;
const grant = {
  access_token: 'temporary-access', refresh_token: 'temporary-refresh',
  scope: 'asset:read', token_type: 'Bearer', expires_in: 3600,
};

describe('hosted OAuth', () => {
  let directory: string;
  let opened: URL[];
  let port: string;
  let exchanges: URLSearchParams[];
  let requests: { url: string; init: RequestInit }[];
  let metadata: Record<string, unknown>;
  let protectedResource: Record<string, unknown>;
  let tokens: Record<string, unknown>;
  let browser: ChildProcess;
  let denyToken: boolean;

  beforeEach(async () => {
    // Each test supplies a specific loopback port, avoiding a developer's login listener.
    const listener = createServer().listen(0, '127.0.0.1');
    await once(listener, 'listening');
    port = String((listener.address() as { port: number }).port);
    listener.close();
    await once(listener, 'close');
    directory = mkdtempSync(join(tmpdir(), 'mg-hosted-auth-'));
    vi.stubEnv('MEDIAGRAPH_CONFIG_DIR', directory);
    vi.stubEnv('MEDIAGRAPH_MCP_URL', resource);
    vi.stubEnv('MEDIAGRAPH_MCP_CLIENT_ID', credentials.client_id);
    vi.stubEnv('MEDIAGRAPH_MCP_CLIENT_SECRET', credentials.client_secret);
    vi.stubEnv('MEDIAGRAPH_MCP_REDIRECT_PORT', port);
    vi.stubEnv('MEDIAGRAPH_MCP_ACCESS_TOKEN', '');
    delete process.env.MEDIAGRAPH_MCP_ACCESS_TOKEN;
    vi.stubEnv('MEDIAGRAPH_PAT', 'unrelated-api-token');
    vi.stubEnv('MEDIAGRAPH_CLIENT_SECRET', 'unrelated-api-secret');
    vi.stubEnv('MEDIAGRAPH_OAUTH_URL', 'https://legacy.example.test');
    protectedResource = { resource, authorization_servers: [origin] };
    metadata = {
      issuer: origin, authorization_endpoint: origin + '/oauth/authorize',
      token_endpoint: origin + '/oauth/token', grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      response_types_supported: ['code'], scopes_supported: ['asset:read', 'asset:write', 'tag:read', 'mcp:read', 'mcp:full'],
    };
    opened = [];
    exchanges = [];
    requests = [];
    tokens = { ...grant };
    denyToken = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      switch (url) {
        case origin + '/.well-known/oauth-protected-resource/mcp': return Response.json(protectedResource);
        case origin + '/.well-known/oauth-authorization-server': return Response.json(metadata);
        case origin + '/oauth/token':
          exchanges.push(new URLSearchParams(String(init.body)));
          if (denyToken) return new Response('sensitive-provider-error ' + grant.refresh_token, { status: 400 });
          return Response.json(tokens);
        default: throw new Error('Unexpected OAuth request');
      }
    });
    browser = new EventEmitter() as ChildProcess;
    browser.unref = vi.fn();
    vi.mocked(spawn).mockImplementation((_, args) => {
      opened.push(new URL(String((args as string[]).at(-1))));
      return browser;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.mocked(spawn).mockReset();
    rmSync(directory, { recursive: true, force: true });
  });

  function callback(url: URL): URL {
    const target = new URL(url.searchParams.get('redirect_uri')!);
    expect(target.href).toBe('http://127.0.0.1:' + port + '/callback');
    target.searchParams.set('state', url.searchParams.get('state')!);
    target.searchParams.set('code', 'synthetic-code');
    return target;
  }

  async function login(auth: HostedAuth, options?: Parameters<HostedAuth['login']>[0]): Promise<URL> {
    const index = opened.length;
    const pending = auth.login(options);
    await Promise.race([pending, vi.waitFor(() => expect(opened.length).toBe(index + 1))]);
    const url = opened[index];
    const [response] = await Promise.all([localFetch(callback(url)), pending]);
    expect(response.status).toBe(200);
    return url;
  }

  it('uses a registered picker client, S256 proof, exact resource and authenticated loopback callbacks', async () => {
    const auth = new HostedAuth();
    expect(auth.isConfigured()).toBe(false);
    await expect(auth.accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    const url = await login(auth);
    const browserOptions = vi.mocked(spawn).mock.calls[0][2];
    expect(browserOptions?.shell).toBe(false);
    expect(browserOptions?.stdio).toBe('ignore');
    expect(browserOptions?.env?.MEDIAGRAPH_MCP_CLIENT_SECRET).toBeUndefined();
    expect(url.origin + url.pathname).toBe(origin + '/oauth/authorize');
    expect(url.href).not.toContain(credentials.client_secret);
    const request = Object.fromEntries(url.searchParams);
    expect(request).toMatchObject({
      client_id: credentials.client_id, code_challenge_method: 'S256', response_type: 'code', resource,
      state: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    expect(request.scope).toBeUndefined();
    expect(requests.map(({ url }) => url)).toEqual([
      origin + '/.well-known/oauth-protected-resource/mcp', origin + '/.well-known/oauth-authorization-server', origin + '/oauth/token',
    ]);
    const exchange = Object.fromEntries(exchanges[0]);
    expect(exchange).toEqual({
      ...credentials, grant_type: 'authorization_code', code: 'synthetic-code', resource,
      redirect_uri: request.redirect_uri, code_verifier: expect.stringMatching(/^[A-Za-z0-9._~-]{43,128}$/),
    });
    expect(createHash('sha256').update(exchange.code_verifier).digest('base64url')).toBe(request.code_challenge);
    expect(requests.every(({ init }) => init.redirect === 'error' && init.credentials === 'omit')).toBe(true);
    expect(JSON.stringify(requests)).not.toContain('unrelated-api');
    expect(JSON.stringify(new HostedStore(resource).load())).not.toContain(credentials.client_secret);
    expect(JSON.stringify(auth.status())).not.toContain(credentials.client_secret);
    await expect(localFetch(callback(url))).rejects.toThrow();
    expect(new HostedAuth().status()).toMatchObject({
      endpoint: resource, authenticated: true, mode: 'oauth', scopes: { list: ['asset:read'] },
      token: { expired: false, hasRefresh: true },
    });
  });

  it('encrypts per endpoint, never touches legacy credentials and clears only this login', async () => {
    const legacy = join(directory, 'tokens.enc');
    writeFileSync(legacy, 'legacy');
    const auth = new HostedAuth();
    await login(auth);
    const files = readdirSync(directory).filter(name => name.startsWith('hosted-'));
    expect(files).toHaveLength(2);
    for (const file of files) {
      const path = join(directory, file);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path).includes(grant.refresh_token)).toBe(false);
      expect(readFileSync(path).includes(grant.access_token)).toBe(false);
    }
    expect(JSON.stringify(auth.status())).not.toContain('temporary-');
    expect(await new HostedAuth().accessToken()).toBe(grant.access_token);
    vi.stubEnv('MEDIAGRAPH_MCP_URL', 'http://127.0.0.1:4455/mcp');
    const other = new HostedAuth();
    expect(other.isConfigured()).toBe(false);
    await other.logout();
    expect(await auth.accessToken()).toBe(grant.access_token);
    await auth.logout();
    expect(auth.status()).toEqual({ endpoint: resource, authenticated: false });
    expect(readFileSync(legacy, 'utf8')).toBe('legacy');
    expect(readdirSync(directory)).toEqual(['tokens.enc']);
  });

  it('narrows discovery scopes, keeps the registered app, and stops a running command on a new login', async () => {
    const running = new HostedAuth();
    const first = await login(running, { readOnly: true });
    expect(first.searchParams.get('scope')).toBe('asset:read tag:read');
    const next = await login(new HostedAuth(), { scopes: ['asset:write'] });
    expect(next.searchParams.get('scope')).toBe('asset:write');
    expect(next.searchParams.get('state')).not.toBe(first.searchParams.get('state'));
    expect(next.searchParams.get('code_challenge')).not.toBe(first.searchParams.get('code_challenge'));
    expect(next.searchParams.get('redirect_uri')).toBe(first.searchParams.get('redirect_uri'));
    expect(next.searchParams.get('client_id')).toBe(credentials.client_id);
    await expect(running.accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(new HostedAuth().status().scopes?.list).toEqual(['asset:read']);
  });

  it.each(['mcp:read', 'mcp:full'])('logs in and rotates the exact %s permission without a picker', async scope => {
    metadata.scopes_supported = ['mcp:read', 'mcp:full'];
    tokens = { ...grant, scope, expires_in: 1 };
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const pending = runHostedAuth('auth', ['login', '--scope', scope]);
    await Promise.race([pending, vi.waitFor(() => expect(opened).toHaveLength(1))]);
    expect(opened[0].searchParams.get('scope')).toBe(scope);
    const [response] = await Promise.all([localFetch(callback(opened[0])), pending]);
    expect(response.status).toBe(200);
    expect(output).toHaveBeenCalledOnce();
    expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({ scopes: { list: [scope] } });
    expect(exchanges[0].get('client_secret')).toBe(credentials.client_secret);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    tokens = { ...tokens, access_token: 'access2', refresh_token: 'refresh2' };
    await expect(new HostedAuth().accessToken()).resolves.toBe('access2');
    expect(Object.fromEntries(exchanges[1])).toEqual({
      grant_type: 'refresh_token', refresh_token: grant.refresh_token, resource, ...credentials,
    });
    now.mockReturnValue(Date.now() + 2000);
    tokens = { ...tokens, scope: scope === 'mcp:read' ? 'mcp:full' : 'mcp:read', refresh_token: 'refresh3' };
    await expect(new HostedAuth().accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(exchanges[2].get('refresh_token')).toBe('refresh2');
    expect(new HostedAuth().status().scopes?.list).toEqual([scope]);
  });

  it('rejects a token for a different connector permission before saving it', async () => {
    const auth = new HostedAuth();
    tokens.scope = 'mcp:full';
    await expect(login(auth)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(login(auth, { scopes: ['mcp:read'] })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    tokens.scope = 'asset:read';
    await expect(login(auth, { scopes: ['mcp:full'] })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(auth.isConfigured()).toBe(false);
  });

  it('accepts only the read permission when a fixed connector defaults the scope', async () => {
    metadata.scopes_supported = ['mcp:read', 'mcp:full'];
    tokens.scope = 'mcp:read';
    const auth = new HostedAuth();
    const url = await login(auth);
    expect(url.searchParams.has('scope')).toBe(false);
    expect(auth.status().scopes?.list).toEqual(['mcp:read']);
    tokens.scope = 'mcp:full';
    await expect(login(auth)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(auth.status().scopes?.list).toEqual(['mcp:read']);
  });

  it.each(['MEDIAGRAPH_MCP_CLIENT_ID', 'MEDIAGRAPH_MCP_CLIENT_SECRET'])('requires %s before login', async key => {
    delete process.env[key];
    await expect(new HostedAuth().login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(opened).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it('never reuses a saved login for a different client, even before expiry', async () => {
    await login(new HostedAuth());
    for (const other of ['other-id', '']) {
      vi.stubEnv('MEDIAGRAPH_MCP_CLIENT_ID', other);
      const auth = new HostedAuth();
      expect(auth.isConfigured()).toBe(false);
      await expect(auth.accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    }
    vi.stubEnv('MEDIAGRAPH_MCP_CLIENT_ID', credentials.client_id);
    delete process.env.MEDIAGRAPH_MCP_CLIENT_SECRET;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600_000);
    await expect(new HostedAuth().accessToken()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(exchanges).toHaveLength(1);
  });

  it('rejects invalid callback ports before opening a browser', async () => {
    for (const value of ['0', '80', '5050/callback', '65536', '']) {
      vi.stubEnv('MEDIAGRAPH_MCP_REDIRECT_PORT', value);
      await expect(new HostedAuth().login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    }
    expect(opened).toHaveLength(0);
  });

  it('fails before opening the browser when the exact registered callback is busy', async () => {
    const first = await login(new HostedAuth());
    const occupied = createServer();
    occupied.listen(Number(callback(first).port), '127.0.0.1');
    await once(occupied, 'listening');
    try {
      await expect(new HostedAuth().login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
      expect(opened).toHaveLength(1);
      expect(exchanges).toHaveLength(1);
    } finally {
      occupied.close();
    }
  });

  it('serializes concurrent rotation, persists both replacements, and never expands scopes', async () => {
    tokens.expires_in = 1;
    const auth = new HostedAuth();
    await login(auth);
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start + 2000);
    expect(auth.status()).toMatchObject({ authenticated: false, token: { expired: true } });
    expect(auth.isConfigured()).toBe(true);
    tokens = { ...tokens, access_token: 'access2', refresh_token: 'refresh2' };
    const other = new HostedAuth();
    expect(await Promise.all([auth.accessToken(), other.accessToken()])).toEqual(['access2', 'access2']);
    expect(exchanges).toHaveLength(2);
    expect(Object.fromEntries(exchanges[1])).toEqual({
      grant_type: 'refresh_token', refresh_token: grant.refresh_token, resource, ...credentials,
    });
    expect(await new HostedAuth().accessToken()).toBe('access2');
    now.mockReturnValue(start + 4000);
    tokens = { ...tokens, access_token: 'access3', refresh_token: 'refresh3', scope: 'asset:write' };
    await expect(auth.accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(exchanges[2].get('refresh_token')).toBe('refresh2');
  });

  it('does not disclose provider errors or replace an existing grant after failed login', async () => {
    const auth = new HostedAuth();
    await login(auth);
    denyToken = true;
    const error = await login(auth).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(String(error)).not.toContain('sensitive-provider-error');
    expect(String(error)).not.toContain(grant.refresh_token);
    expect(await auth.accessToken()).toBe(grant.access_token);
  });

  it('treats unreadable credentials and an expired grant without refresh as signed out', async () => {
    delete tokens.refresh_token;
    tokens.expires_in = 1;
    const auth = new HostedAuth();
    await login(auth);
    expect(await auth.accessToken()).toBe(grant.access_token);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    expect(auth.isConfigured()).toBe(false);
    await expect(auth.accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    expect(exchanges).toHaveLength(1);
    const file = readdirSync(directory).find(path => path.endsWith('.enc'))!;
    writeFileSync(join(directory, file), 'unreadable');
    const fresh = new HostedAuth();
    expect(fresh.status()).toEqual({ endpoint: resource, authenticated: false });
    await expect(fresh.accessToken()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it.each(['state', 'denial', 'duplicate'])('rejects %s callbacks without token exchange and closes the port', async problem => {
    const auth = new HostedAuth();
    const result = expect(auth.login()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const target = callback(opened[0]);
    if (problem === 'state') target.searchParams.set('state', 'wrong');
    if (problem === 'denial') target.searchParams.set('error', 'untrusted-contents');
    if (problem === 'duplicate') target.searchParams.append('code', 'another-code');
    const response = await localFetch(target);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain('untrusted-contents');
    await result;
    expect(exchanges).toHaveLength(0);
    await expect(localFetch(target)).rejects.toThrow();
  });

  it('cleans up when no browser can open', async () => {
    const result = expect(new HostedAuth().login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    browser.emit('error', new Error('launch failed'));
    await result;
    await expect(localFetch(callback(opened[0]))).rejects.toThrow();
    expect(exchanges).toHaveLength(0);
  });

  it('times out a missing callback and releases the listener', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = expect(new HostedAuth().login()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(300_001);
    await result;
    vi.useRealTimers();
    await expect(localFetch(callback(opened[0]))).rejects.toThrow();
  });

  it('rejects mixed, unsupported and empty scope requests before consent', async () => {
    const auth = new HostedAuth();
    for (const scopes of [['mcp:read', 'asset:read'], ['mcp:full', 'mcp:read'], ['asset'], ['tag:write'], []]) {
      await expect(auth.login({ scopes })).rejects.toMatchObject({ code: 'BAD_ARGS' });
    }
    metadata.scopes_supported = ['mcp:read', 'asset:write'];
    await expect(auth.login({ readOnly: true })).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(opened).toHaveLength(0);
  });

  it('pins discovery and all OAuth endpoints to the exact configured resource and issuer', async () => {
    const auth = new HostedAuth();
    protectedResource.resource = 'https://other.test/mcp';
    await expect(auth.login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    protectedResource = { resource, authorization_servers: ['https://other.test'] };
    await expect(auth.login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    protectedResource.authorization_servers = [origin];
    for (const field of ['issuer', 'token_endpoint', 'authorization_endpoint']) {
      const previous = metadata[field];
      metadata[field] = 'https://other.test/oauth';
      await expect(auth.login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
      metadata[field] = previous;
    }
    metadata.registration_endpoint = origin + '/oauth/register';
    metadata.token_endpoint_auth_methods_supported = ['none'];
    await expect(auth.login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(requests.every(({ url }) => url.startsWith(origin + '/.well-known/'))).toBe(true);
    expect(opened).toHaveLength(0);
  });

  it('uses only a dedicated hosted bearer in unattended mode and keeps it out of status and files', async () => {
    delete process.env.MEDIAGRAPH_MCP_URL;
    delete process.env.MEDIAGRAPH_MCP_CLIENT_ID;
    delete process.env.MEDIAGRAPH_MCP_CLIENT_SECRET;
    vi.stubEnv('MEDIAGRAPH_MCP_ACCESS_TOKEN', 'hosted-bearer');
    const auth = new HostedAuth();
    expect(auth.status()).toEqual({ endpoint: 'https://mediagraph.io/mcp', authenticated: true, mode: 'env' });
    expect(auth.isConfigured()).toBe(true);
    expect(await auth.accessToken()).toBe('hosted-bearer');
    await expect(auth.login()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    await expect(auth.logout()).rejects.toMatchObject({ code: 'CONFIG_ERROR' });
    expect(readdirSync(directory)).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('rejects invalid and insecure endpoint configuration and malformed bearer values', () => {
    for (const endpoint of ['not a url', 'file:///mcp', 'http://example.test/mcp', 'http://127.0.0.1.example.test/mcp',
      'https://me@example.test/mcp', origin + '/mcp?secret=test', origin + '/mcp#foo', origin + '/api']) {
      vi.stubEnv('MEDIAGRAPH_MCP_URL', endpoint);
      expect(() => new HostedAuth()).toThrow(/MEDIAGRAPH_MCP_URL/);
    }
    vi.stubEnv('MEDIAGRAPH_MCP_URL', 'http://localhost:3000/mcp');
    vi.stubEnv('MEDIAGRAPH_MCP_ACCESS_TOKEN', 'bad value');
    expect(() => new HostedAuth()).toThrow(/MEDIAGRAPH_MCP_ACCESS_TOKEN/);
  });
});
