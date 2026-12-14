import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { HostedAuth } from '../auth/hosted.js';
import { cliDefinition, connectHosted, discoverTools, hostedError, resultBody } from '../core/hosted.js';
import { runCommand } from './commands.js';
import { CliError } from './errors.js';
import { isLocalFileCall, localFileDefinition, runLocalFileCall } from './hosted-files.js';

export async function runHostedAuth(command: string, rest: string[]): Promise<void> {
  const auth = new HostedAuth();
  const [sub, ...options] = command === 'auth' ? rest : [command, ...rest];
  const emit = (value: unknown) => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
  switch (sub) {
    case 'login':
    case 'authorize': {
      if (!options.length) await auth.login({});
      else if (options.length === 1 && options[0] === '--read-only') await auth.login({ readOnly: true });
      else if (options.length === 2 && ['--scope', '--scopes'].includes(options[0])) {
        const scopes = options[1].split(',').map(scope => scope.trim());
        if (scopes.some(s => !s || s.startsWith('-'))) throw new CliError('BAD_ARGS', 'Provide entity permissions or one fixed MCP permission.');
        await auth.login({ scopes });
      } else {
        throw new CliError('BAD_ARGS', 'Use mediagraph auth login [--read-only | --scope asset:read,tag:write | --scope mcp:read | --scope mcp:full].');
      }
      emit(auth.status());
      return;
    }
    case 'logout':
    case 'revoke':
      await auth.logout();
      emit({ ok: true, loggedOut: true, message: 'Local login cleared. Disconnect the app in Mediagraph to revoke access.' });
      return;
    case 'status':
    case 'whoami':
    case undefined:
      emit(auth.status());
      return;
    default: throw new CliError('UNKNOWN_COMMAND', 'Use auth login, status or logout.');
  }
}

export async function runHostedCommand(command: string, rest: string[]): Promise<void> {
  const client = await connectHosted();
  try {
    const tools = await discoverTools(client);
    const catalog = tools.map(cliDefinition);
    const readOnly = new Set(tools.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name));
    const definitions = catalog.map(t => localFileDefinition(t, catalog));
    await runCommand({
      catalog: definitions,
      async prepare(tool, flags) {
        // A requested poll must be a visible read tool, and must be available
        // before we create a job. Never paginate an unknown side-effecting call.
        const wait = tool._meta?.wait;
        if (flags.wait && (!wait || !readOnly.has(wait.pollTool) || !Array.isArray(wait.terminal) ||
            !wait.terminal.length || typeof wait.statusField !== 'string')) {
          throw new CliError('BAD_ARGS', '--wait is unavailable for this tool or grant.');
        }
        if (flags.all && (!readOnly.has(tool.name) || !Object.hasOwn(tool.inputSchema.properties, 'page') ||
            !Object.hasOwn(tool.inputSchema.properties, 'per_page'))) {
          throw new CliError('BAD_ARGS', '--all requires a paginated read tool.');
        }
      },
      preview(tool, args) {
        const name = tool.name;
        return {
          dry_run: true, tool: name,
          request: isLocalFileCall(name, args)
            ? { method: 'multipart', local: true }
            : { method: 'tools/call', params: { name, arguments: args } },
        };
      },
      async call(name, args) {
        const tool = catalog.find(t => t.name === name);
        if (!tool) throw new CliError('UNKNOWN_TOOL', 'Tool unavailable in the current grant.');
        if (isLocalFileCall(name, args)) return runLocalFileCall(client, catalog, name, args);
        for (const key of tool.inputSchema.required) {
          if (!Object.hasOwn(args, key)) throw new CliError('BAD_ARGS', 'Missing required flag --' + key);
        }
        // --json bypasses the flag parser. Keep local options off the wire.
        for (const key of Object.keys(args)) {
          if (!Object.hasOwn(tool.inputSchema.properties, key) &&
              (['file_path', 'file_paths', 'checkpoint', 'resume'].includes(key) || tool.inputSchema.additionalProperties === false)) {
            throw new CliError('BAD_ARGS', 'Unknown argument: ' + key);
          }
        }
        return resultBody(await client.callTool({ name, arguments: args }) as CallToolResult);
      },
    }, command, rest);
  } catch (error) {
    throw hostedError(error);
  } finally {
    await client.close();
  }
}
