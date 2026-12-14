// Compatibility only. Do not add tools here. New commands come from hosted tools/list.
import { DryRunIntercept } from '../api/client.js';
import { allEntityScopes, parseScopeArg } from '../api/scopes.js';
import { Runtime, getAuthStatus, runLogout } from '../core/runtime.js';
import { handleTool, toolDefinitions } from '../tools/index.js';
import type { ToolResult } from '../tools/shared.js';
import { CliError } from './errors.js';
import type { ToolBackend } from './commands.js';

export function createLegacyBackend(): ToolBackend {
  const runtime = new Runtime(undefined, 'cli');
  return {
    catalog: toolDefinitions,
    async prepare(definition, flags) {
      runtime.client.dryRun = flags.dryRun;
      if (!flags.dryRun && definition.name !== 'reauthorize' && !(await runtime.getAuth()) && !(await runtime.runAutoAuth())) {
        throw new CliError('AUTH_REQUIRED', 'REST authentication required.', 'Use MEDIAGRAPH_BACKEND=legacy mediagraph auth login.');
      }
    },
    async call(name, args) {
      try {
        const result = await handleTool(name, args, runtime.toolContext());
        return parseToolResult(result, name);
      } catch (error) {
        if (error instanceof DryRunIntercept) return { dry_run: true, tool: name, request: error.call };
        throw error;
      }
    },
  };
}

function parseToolResult(result: ToolResult, name: string): unknown {
  const text = result.content[0]?.text ?? '';
  if (result.plainText && !result.isError) return text;
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* tool returned plain text */ }
  if (result.isError) {
    throw new CliError('TOOL_ERROR', typeof body === 'string' ? body : `Tool ${name} returned an error`,
      undefined, typeof body === 'object' && body ? { result: body } : undefined);
  }
  return body;
}

/**
 * Resolve scope flags on `auth login`:
 *   --read-only            preset: every entity at :read
 *   --scope <CSV>          explicit list (entity or group keys; bare → :write)
 *   (no flag)              default: every entity at :write (full read-write)
 *
 * The default emits entity-level scopes rather than legacy bare `write` —
 * the server's scope check honors `read` as full-read but does not treat
 * bare `write` as full-write. Entity-level is the modern, reliable shape.
 */
function parseLoginScopeFlags(args: string[]): string[] | undefined {
  const readOnly = args.includes('--read-only');
  const scopeIdx = args.findIndex(a => a === '--scope' || a === '--scopes');
  const explicit = scopeIdx !== -1 ? args[scopeIdx + 1] : undefined;

  if (readOnly && explicit !== undefined) {
    throw new CliError('BAD_ARGS', '--read-only and --scope are mutually exclusive.',
      'Pass one or the other.');
  }
  if (explicit !== undefined) {
    if (!explicit || explicit.startsWith('-')) {
      throw new CliError('BAD_ARGS', '--scope requires a value (CSV of scope keys).',
        'Example: --scope "asset:read,tag:read,collections:write"');
    }
    try {
      return parseScopeArg(explicit);
    } catch (e) {
      throw new CliError('BAD_ARGS', e instanceof Error ? e.message : String(e));
    }
  }
  if (readOnly) return allEntityScopes('read');
  return allEntityScopes('write');
}

export async function runLegacyAuth(command: string, rest: string[]): Promise<void> {
  const runtime = new Runtime(undefined, 'cli');
  const emit = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  const sub = command === 'auth' ? rest[0] : command;
  const subArgs = command === 'auth' ? rest.slice(1) : rest;

  switch (sub) {
    case 'login':
    case 'authorize': {
      if (subArgs.includes('--pat')) {
        throw new CliError('BAD_ARGS', 'Set MEDIAGRAPH_PAT and MEDIAGRAPH_ORGANIZATION_ID in the environment.');
      }
      const scopes = parseLoginScopeFlags(subArgs);
      const ok = await runtime.runAutoAuth(scopes);
      if (!ok) throw new CliError('AUTH_REQUIRED', 'OAuth authorization failed.');
      emit(getAuthStatus(runtime));
      return;
    }
    case 'logout':
    case 'revoke': {
      const result = await runLogout(runtime);
      emit({ ok: true, loggedOut: true, ...result });
      return;
    }
    case 'status':
    case 'whoami':
    case undefined: {
      emit(getAuthStatus(runtime));
      return;
    }
    default:
      throw new CliError('UNKNOWN_COMMAND', `Unknown auth subcommand: ${sub}`, 'Use login, logout, or status.');
  }
}
