import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenStore } from '../auth/token-store.js';
import { runCli } from '../cli/index.js';
import { Runtime } from '../core/runtime.js';
import { runSync } from '../sync/runner.js';
import { watchSync } from '../sync/watcher.js';

const routes = vi.hoisted(() => ({
  hosted: vi.fn(), legacy: vi.fn(), hostedAuth: vi.fn(), legacyAuth: vi.fn(),
  desktop: vi.fn(), bridge: vi.fn(), socket: vi.fn(),
}));
vi.mock('../cli/hosted.js', () => ({ runHostedAuth: routes.hostedAuth, runHostedCommand: routes.hosted }));
vi.mock('../cli/legacy.js', () => ({ runLegacyAuth: routes.legacyAuth, createLegacyBackend: () => ({}) }));
vi.mock('../cli/commands.js', () => ({ runCommand: routes.legacy }));
vi.mock('../server.js', () => ({ runServer: routes.desktop }));
vi.mock('../hosted-server.js', () => ({ runHostedServer: routes.bridge }));
vi.mock('ws', () => ({ default: routes.socket }));
vi.mock('../sync/runner.js', () => ({ runSync: vi.fn() }));
vi.mock('../sync/watcher.js', () => ({ watchSync: vi.fn() }));
vi.mock('../sync/config.js', () => ({ loadConfig: () => ({ frequency: 'hourly' }) }));

const originalExitCode = process.exitCode;
const api = 'https://api.staging.example.test';
const mcp = 'https://staging.example.test/mcp';
const connectorSettings = ['MEDIAGRAPH_MCP_CLIENT_ID', 'MEDIAGRAPH_MCP_CLIENT_SECRET', 'MEDIAGRAPH_MCP_REDIRECT_PORT'];
const overrides = {
  MEDIAGRAPH_API_URL: api,
  MEDIAGRAPH_OAUTH_URL: 'https://staging.example.test',
  MEDIAGRAPH_CLIENT_ID: 'custom-client',
  MEDIAGRAPH_CLIENT_SECRET: 'custom-client-secret',
  MEDIAGRAPH_REDIRECT_PORT: '54545',
};

beforeEach(() => {
  for (const key of [...Object.keys(overrides), 'MEDIAGRAPH_BACKEND', 'MEDIAGRAPH_PAT', 'MEDIAGRAPH_ORGANIZATION_ID',
    'MEDIAGRAPH_MCP_ACCESS_TOKEN', 'MEDIAGRAPH_MCP_URL', ...connectorSettings]) {
    vi.stubEnv(key, '');
    delete process.env[key];
  }
  vi.stubEnv('MEDIAGRAPH_NO_UPDATE_CHECK', '1');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Unexpected request')));
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  vi.spyOn(TokenStore.prototype, 'load').mockReturnValue(null);
  vi.spyOn(Runtime.prototype, 'runAutoAuth').mockResolvedValue(false);
  process.exitCode = undefined;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  process.exitCode = originalExitCode;
});

async function expectRejected(args: string[], code = 'CONFIG_ERROR') {
  await runCli(args);
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('"code": "' + code + '"'));
  expect(process.exitCode).toBe(code === 'AUTH_REQUIRED' ? 3 : 1);
  for (const handler of Object.values(routes)) expect(handler).not.toHaveBeenCalled();
  expect(runSync).not.toHaveBeenCalled();
  expect(watchSync).not.toHaveBeenCalled();
  expect(Runtime.prototype.runAutoAuth).not.toHaveBeenCalled();
}

describe('CLI backend routing', () => {
  it('defaults CLI and auth to hosted and bare stdio to the desktop server', async () => {
    await runCli(['list-tools']);
    await runCli(['auth', 'status']);
    await runCli(['serve']);
    expect(routes.hosted).toHaveBeenCalledOnce();
    expect(routes.hostedAuth).toHaveBeenCalledOnce();
    expect(routes.desktop).toHaveBeenCalledOnce();
    expect(routes.bridge).not.toHaveBeenCalled();
    expect(process.stderr.write).not.toHaveBeenCalled();
  });

  it.each(Object.entries(overrides))('keeps %s on REST for tools and auth and rejects mixed settings', async (key, value) => {
    vi.stubEnv(key, value);
    await runCli(['list-tools']);
    await runCli(['auth', 'login']);
    expect(routes.legacy).toHaveBeenCalledOnce();
    expect(routes.legacyAuth).toHaveBeenCalledOnce();
    expect(routes.hosted).not.toHaveBeenCalled();
    expect(routes.hostedAuth).not.toHaveBeenCalled();
    vi.clearAllMocks();
    vi.stubEnv('MEDIAGRAPH_MCP_URL', mcp);
    await expectRejected(['list-tools']);
  });

  it.each(connectorSettings)('recognizes %s as hosted configuration before routing to REST', async key => {
    vi.stubEnv(key, 'configured');
    await runCli(['serve']);
    expect(routes.bridge).toHaveBeenCalledOnce();
    vi.clearAllMocks();
    vi.stubEnv('MEDIAGRAPH_API_URL', api);
    await expectRejected(['auth', 'login']);
  });

  it.each([['legacy'], ['hosted']])('respects an explicit %s backend across separate login settings', async mode => {
    vi.stubEnv('MEDIAGRAPH_BACKEND', mode);
    vi.stubEnv('MEDIAGRAPH_MCP_ACCESS_TOKEN', 'synthetic-hosted');
    vi.stubEnv('MEDIAGRAPH_API_URL', api);
    await runCli(['auth', 'logout']);
    await runCli(['serve']);
    expect(routes[mode === 'legacy' ? 'legacyAuth' : 'hostedAuth']).toHaveBeenCalledOnce();
    expect(routes[mode === 'legacy' ? 'desktop' : 'bridge']).toHaveBeenCalledOnce();
    expect(process.stderr.write).not.toHaveBeenCalled();
  });

  it.each(['sync run archive', 'watch asset 42', 'serve', 'serve --hosted', 'auth status', 'list-tools'])(
    'rejects an invalid backend before running %s', async command => {
      vi.stubEnv('MEDIAGRAPH_BACKEND', 'hostd');
      vi.stubEnv('MEDIAGRAPH_MCP_URL', mcp);
      await expectRejected(command.split(' '));
    },
  );

  it.each(['sync run archive', 'watch asset 42'])('never runs %s with hosted credentials', async command => {
    vi.stubEnv('MEDIAGRAPH_MCP_ACCESS_TOKEN', 'synthetic-hosted');
    await expectRejected(command.split(' '));
    expect(TokenStore.prototype.load).not.toHaveBeenCalled();
  });

  it.each([
    ['', ''], [' ', '712'], ['', '712'], ['synthetic-pat', ''], ['synthetic-pat', '712-invalid'], ['synthetic-pat', '0'],
  ])('refuses incomplete or invalid PAT settings without falling back to another organization', async (pat, org) => {
    vi.stubEnv('MEDIAGRAPH_PAT', pat);
    vi.stubEnv('MEDIAGRAPH_ORGANIZATION_ID', org);
    await expectRejected(['list-tools']);
  });

  it('starts the hosted bridge explicitly and refuses contradictory selections', async () => {
    await runCli(['serve', '--hosted']);
    expect(routes.bridge).toHaveBeenCalledOnce();
    vi.clearAllMocks();
    vi.stubEnv('MEDIAGRAPH_BACKEND', 'legacy');
    await expectRejected(['serve', '--hosted']);
  });
});

describe('scheduled REST authentication', () => {
  it.each(['run', 'watch'])('sync %s preserves PAT organization and bypasses OAuth entirely', async subcommand => {
    vi.stubEnv('MEDIAGRAPH_PAT', 'synthetic-pat');
    vi.stubEnv('MEDIAGRAPH_ORGANIZATION_ID', '712');
    vi.stubEnv('MEDIAGRAPH_API_URL', api);
    const fetch = vi.fn().mockResolvedValue(Response.json({ id: 42 }));
    vi.stubGlobal('fetch', fetch);
    await runCli(['sync', subcommand, 'archive']);
    const handler = subcommand === 'run' ? vi.mocked(runSync) : vi.mocked(watchSync);
    expect(handler).toHaveBeenCalledOnce();
    const client = handler.mock.calls[0][1];
    await client.getAsset(42);
    const [url, options] = fetch.mock.calls[0];
    expect(new URL(url).origin).toBe(api);
    expect(options.headers).toMatchObject({
      OrganizationId: '712', Authorization: 'Basic ' + Buffer.from(':synthetic-pat').toString('base64'),
    });
    expect(TokenStore.prototype.load).not.toHaveBeenCalled();
    expect(Runtime.prototype.runAutoAuth).not.toHaveBeenCalled();
  });

  it('rejects a missing REST login without opening a browser', async () => {
    await expectRejected(['sync', 'run', 'archive'], 'AUTH_REQUIRED');
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('MEDIAGRAPH_BACKEND=legacy'));
  });

  it.each([['PAT', '712'], ['OAuth', '999']])('watches the active %s organization when REST OAuth is stored', async (mode, org) => {
    if (mode === 'PAT') {
      vi.stubEnv('MEDIAGRAPH_PAT', 'synthetic-pat');
      vi.stubEnv('MEDIAGRAPH_ORGANIZATION_ID', '712');
    }
    vi.stubEnv('MEDIAGRAPH_API_URL', api);
    vi.mocked(TokenStore.prototype.load).mockReturnValue({
      organizationId: 999,
      tokens: { access_token: 'unused', expires_at: Date.now() + 3600000, expires_in: 3600, token_type: 'Bearer' },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ token: 'synthetic-jwt' })));
    routes.socket.mockImplementation(() => {
      const socket = Object.assign(new EventEmitter(), { close: vi.fn() });
      queueMicrotask(() => socket.emit('message', JSON.stringify({ message: { type: 'done' } })));
      return socket;
    });
    await runCli(['watch', 'upload', '42', '--ws-only', '--timeout', '1']);
    expect(routes.socket).toHaveBeenCalledOnce();
    const url = new URL(routes.socket.mock.calls[0][0]);
    expect(url.origin).toBe('wss://api.staging.example.test');
    expect(url.searchParams.get('organization_id')).toBe(org);
    if (mode === 'PAT') expect(TokenStore.prototype.load).not.toHaveBeenCalled();
    expect(process.stderr.write).not.toHaveBeenCalled();
  });
});
