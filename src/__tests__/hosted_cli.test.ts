import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { runCli } from '../cli/index.js';
import { discoverTools, resultBody } from '../core/hosted.js';

// Exercise the real SDK, transport, flag parser and formatter. A server can
// release these tools without an entry in the local compatibility registry.
vi.mock('../api/client.js', () => { throw new Error('Loaded legacy API client'); });
vi.mock('../tools/index.js', () => { throw new Error('Loaded legacy catalog'); });

const endpoint = 'https://example.test/mcp';
const originalExitCode = process.exitCode;
const schema = (properties = {}, required: string[] = []) => ({
  type: 'object' as const, properties, required, additionalProperties: false,
});
const lookup: Tool = {
  name: 'remote_lookup', description: 'Find records online',
  annotations: { readOnlyHint: true },
  inputSchema: schema({ limit: { type: 'integer' }, query: { type: 'string' } }, ['query']),
};
const list: Tool = {
  name: 'remote_list', description: 'Read records', annotations: { readOnlyHint: true },
  inputSchema: schema({ page: { type: 'integer' }, per_page: { type: 'integer', maximum: 48 }, guid: { type: 'string' } }),
};
const create: Tool = {
  name: 'remote_create', description: 'Submit request', annotations: { readOnlyHint: false },
  inputSchema: schema(),
  _meta: { wait: { pollTool: 'remote_list', idField: 'guid', pollIdParam: 'guid', statusField: 'state', terminal: ['done'] } },
};

type Call = { name: string; arguments: Record<string, unknown> };
let calls: Call[];
let catalog: Tool[];
let output: string;
let errors: string;
let respond: (call: Call) => unknown;

function success(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: Array.isArray(value) ? { items: value } : value as Record<string, unknown>,
  };
}

async function cli(...args: string[]) {
  output = errors = '';
  process.exitCode = 0;
  await runCli(args);
  expect(output && errors).toBe('');
  expect(output + errors).not.toContain('test-credential');
  return JSON.parse(output || errors);
}

beforeEach(() => {
  calls = [];
  catalog = [lookup, list, create];
  respond = call => success(call.arguments);
  vi.stubEnv('MEDIAGRAPH_BACKEND', 'hosted');
  vi.stubEnv('MEDIAGRAPH_MCP_URL', endpoint);
  vi.stubEnv('MEDIAGRAPH_MCP_ACCESS_TOKEN', 'test-credential');
  vi.stubEnv('MEDIAGRAPH_NO_UPDATE_CHECK', '1');
  vi.spyOn(process.stdout, 'write').mockImplementation(value => { output += String(value); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation(value => { errors += String(value); return true; });
  vi.stubGlobal('fetch', vi.fn(async (url: URL, init: RequestInit) => {
    if (url.href !== endpoint || new Headers(init.headers).get('authorization') !== 'Bearer test-credential' ||
        init.redirect !== 'error') throw new Error('Unexpected transport');
    if (init.method === 'GET') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    function rpc(result: unknown) { return Response.json({ jsonrpc: '2.0', id, result }); }
    if (method === 'initialize') return rpc({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' },
    });
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method === 'tools/list') {
      if (params?.cursor === 'next') return rpc({ tools: catalog.slice(1) });
      return rpc({ tools: catalog.slice(0, 1), nextCursor: 'next' });
    }
    if (method !== 'tools/call') throw new Error('Unexpected method');
    calls.push(params);
    const result = respond(params);
    return result instanceof Response ? result : rpc(result);
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  process.exitCode = originalExitCode;
});

describe('hosted command discovery', () => {
  it('finds, explains, and invokes a server-only tool using its current schema', async () => {
    expect(await cli('list-tools')).toMatchObject([{ name: lookup.name }, { name: list.name }, { name: create.name, wait: true }]);
    expect(await cli('search-tools', 'submit', '--limit', '1')).toMatchObject([{ name: create.name }]);
    output = '';
    await runCli([list.name, '--help']);
    expect(output).toContain('--per_page');
    expect(await cli(lookup.name, '--query', 'first', '--limit', '7')).toEqual({ query: 'first', limit: 7 });
    expect(await cli(list.name, '--json', '{"page":3}', '--envelope')).toMatchObject({ ok: true, data: { page: 3 } });
    expect(calls).toHaveLength(2);
    catalog = [lookup];
    expect(await cli(list.name)).toMatchObject({ code: 'UNKNOWN_COMMAND' });
    expect(await cli('get_asset', '--id', '3')).toMatchObject({ code: 'UNKNOWN_COMMAND' });
    expect(calls).toHaveLength(2);
  });

  it('previews without executing and rejects invalid input or unsupported flags before a write', async () => {
    expect(await cli(create.name, '--dry-run')).toMatchObject({ dry_run: true, request: { method: 'tools/call' } });
    expect(await cli(create.name, '--json', '{"file_path":"/tmp/private"}')).toMatchObject({ code: 'BAD_ARGS' });
    expect(await cli(create.name, '--all')).toMatchObject({ code: 'BAD_ARGS' });
    expect(await cli(lookup.name, '--query', 'x', '--wait')).toMatchObject({ code: 'BAD_ARGS' });
    catalog = [create];
    expect(await cli(create.name, '--wait')).toMatchObject({ code: 'BAD_ARGS' });
    catalog = [create, { ...list, annotations: {} }];
    expect(await cli(create.name, '--wait')).toMatchObject({ code: 'BAD_ARGS' });
    expect(calls).toHaveLength(0);
  });

  it('respects the schema maximum and follows a filtered empty page exactly once', async () => {
    respond = ({ arguments: args }) => success(args.page === 1
      ? { assets: [], next_page: 2, returned_count: 0 } : { assets: [{ id: 8 }], returned_count: 1 });
    const result = await cli(list.name, '--all');
    expect(result).toMatchObject({ assets: [{ id: 8 }], returned_count: 1, _pages_fetched: 2 });
    expect(result).not.toHaveProperty('next_page');
    expect(calls.map(c => c.arguments)).toEqual([{ page: 1, per_page: 48 }, { page: 2, per_page: 48 }]);
  });

  it('follows server polling metadata and matches the submitted guid', async () => {
    respond = ({ name }) => name === create.name ? success({ guid: 'abc' }) : success([{ guid: 'abc', state: 'done' }]);
    expect(await cli(create.name, '--wait', '--wait-poll', '0.001')).toEqual([{ guid: 'abc', state: 'done' }]);
    expect(calls.map(c => [c.name, c.arguments])).toEqual([[create.name, {}], [list.name, { guid: 'abc' }]]);
  });

  it('retains the submitted job when the status tool is denied', async () => {
    respond = ({ name }) => name === create.name ? success({ guid: 'abc' }) : { isError: true, content: [{ type: 'text', text: 'Denied' }] };
    expect(await cli(create.name, '--wait', '--wait-poll', '0.001')).toMatchObject({
      code: 'TOOL_ERROR', error: expect.stringMatching(/already submitted/), context: { submitted: { guid: 'abc' }, pollError: 'Denied' },
    });
    expect(calls.map(c => c.name)).toEqual([create.name, list.name]);
  });

  it.each([[401, 'AUTH_REQUIRED'], [403, 'INSUFFICIENT_SCOPE'], [429, 'RATE_LIMITED'], [503, 'NETWORK']] as const)(
    'does not retry or fall back when a write returns HTTP %i', async (status, code) => {
      respond = () => new Response('test-credential', { status });
      expect(await cli(create.name)).toMatchObject({ code });
      expect(calls.map(c => c.name)).toEqual([create.name]);
    });

  it('discards duplicate or looping catalog pages', async () => {
    const listTools = vi.fn().mockResolvedValue({ tools: [], nextCursor: 'cycle' });
    await expect(discoverTools({ listTools })).rejects.toThrow(/pagination/);
    listTools.mockResolvedValue({ tools: [list, list] });
    await expect(discoverTools({ listTools })).rejects.toThrow(/Duplicate/);
  });

  it('distinguishes a text source from a JSON array and a real items envelope', () => {
    expect(resultBody({ content: [{ type: 'text', text: '[12]' }], structuredContent: { text: '[12]' } })).toBe('[12]');
    expect(resultBody(success([12]))).toEqual([12]);
    expect(resultBody(success({ items: [12] }))).toEqual({ items: [12] });
  });
});
