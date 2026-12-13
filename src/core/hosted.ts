import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { HostedAuth } from '../auth/hosted.js';
import { CliError } from '../cli/errors.js';
import type { ToolDefinition } from '../tools/shared.js';

// A command uses exactly one configured resource and grant. The SDK negotiates
// MCP and validates responses. We supply authorization per request so a long
// transfer can refresh without ever replaying a write or falling back to REST.
export async function connectHosted(auth = new HostedAuth()): Promise<Client> {
  const client = new Client({ name: 'mediagraph-cli', version: '1.0.0' });
  const endpoint = auth.endpoint;
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: async (url, init) => {
      if (String(url) !== endpoint.href) throw new CliError('CONFIG_ERROR', 'Unexpected MCP resource.');
      const headers = new Headers(init?.headers);
      headers.set('Authorization', 'Bearer ' + await auth.accessToken());
      const response = await fetch(endpoint, { ...init, headers, redirect: 'error' });
      // This server is stateless. The SDK also checks for an optional GET stream.
      if (response.ok || (init?.method === 'GET' && response.status === 405)) return response;
      await response.body?.cancel();
      const status = response.status;
      if (status === 401) throw new CliError('AUTH_REQUIRED', 'Mediagraph rejected the hosted grant.', 'Run mediagraph auth login.');
      if (status === 403) throw new CliError('INSUFFICIENT_SCOPE', 'Access denied by the hosted MCP server.');
      if (status === 429) throw new CliError('RATE_LIMITED', 'Mediagraph rate limit reached.',
        'Wait before retrying.', { retryAfter: response.headers.get('Retry-After') });
      if (status === 413) throw new CliError('BAD_ARGS', 'MCP request too large.', 'Use --file_path for multipart uploads.');
      throw new CliError('NETWORK', 'Hosted MCP returned HTTP ' + status + '.', 'Check MEDIAGRAPH_MCP_URL and the server deployment.');
    },
  });
  try {
    await client.connect(transport);
    return client;
  } catch (error) {
    await client.close();
    throw hostedError(error);
  }
}

export function hostedError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof McpError) {
    if (error.code === -32602) {
      return new CliError('BAD_ARGS', 'Tool unavailable or invalid arguments.', 'Check list-tools and the current grant.');
    }
    return new CliError('TOOL_ERROR', 'MCP request failed (' + error.code + ').', 'Check the result before retrying a write.');
  }
  return new CliError('NETWORK', 'Hosted MCP request failed.', 'Check the endpoint and the result before retrying a write.');
}

// Never cache tools across commands, logins or organizations. The server
// filters both names and individual argument schemas by the current grant.
export async function discoverTools(client: Pick<Client, 'listTools'>): Promise<Tool[]> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor === undefined ? {} : { cursor });
    for (const tool of page.tools) {
      if (tools.has(tool.name)) throw new CliError('TOOL_ERROR', 'Duplicate tool in hosted catalog.');
      tools.set(tool.name, tool);
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (!cursor || cursors.has(cursor) || cursors.size >= 1000) {
        throw new CliError('TOOL_ERROR', 'Invalid pagination in hosted catalog.');
      }
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  return [...tools.values()];
}

export function cliDefinition(tool: Tool): ToolDefinition {
  const schema = tool.inputSchema;
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(key => typeof key !== 'string'))) {
    throw new CliError('TOOL_ERROR', 'Invalid required properties for ' + tool.name);
  }
  return {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: { ...schema, properties: schema.properties ?? {}, required: schema.required ?? [] },
    _meta: tool._meta,
  };
}

/** Preserve Rails' JSON array, scalar and raw text outputs on stdout. */
export function resultBody(result: CallToolResult): unknown {
  const first = result.content.find(part => part.type === 'text');
  const text = first?.type === 'text' ? first.text : undefined;
  if (result.isError) throw new CliError('TOOL_ERROR', text || 'Mediagraph could not complete this request.');
  const fields = result.structuredContent;
  if (text !== undefined && (result._meta?.plainText === true || fields?.text === text)) return text;
  if (text === undefined) return fields ?? result.content;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return fields ?? text; }
  if (Array.isArray(parsed) && Array.isArray(fields?.items)) return fields.items;
  if (fields && Object.keys(fields).length === 1 && 'value' in fields && fields.value === parsed) return parsed;
  return fields ?? parsed;
}
