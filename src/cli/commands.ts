import { performance } from 'node:perf_hooks';
import type { ToolDefinition } from '../tools/shared.js';
import { ArgParseError, helpFor, parseToolArgs } from './args.js';
import { CliError } from './errors.js';
import { stripGlobalFlags, type GlobalFlags } from './global_flags.js';
import { isPaginated, paginate } from './pagination.js';
import { runToolSearchCli } from './search.js';
import { validateWaitArguments, waitForTerminal, WaitTimeout } from './wait.js';

export interface ToolBackend {
  catalog: ToolDefinition[];
  prepare?(tool: ToolDefinition, flags: GlobalFlags): Promise<void>;
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  preview?(tool: ToolDefinition, args: Record<string, unknown>): unknown;
}

interface Envelope {
  ok: boolean;
  tool: string;
  data: unknown;
  meta: {
    duration_ms: number;
    dry_run?: boolean;
    waited?: boolean;
    paginated?: boolean;
  };
}

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function pageMaximum(tool: ToolDefinition, key: string): number | undefined {
  const field = tool.inputSchema.properties[key] as { maximum?: number } | undefined;
  return field?.maximum;
}

export async function runCommand(backend: ToolBackend, command: string, rest: string[]): Promise<void> {
  if (command === 'search-tools' || command === 'find-tool') {
    runToolSearchCli(backend.catalog, rest);
    return;
  }
  if (command === 'list-tools') {
    const { flags } = stripGlobalFlags(rest);
    emit(backend.catalog.map(t => ({
      name: t.name,
      description: flags.brief ? t.description.split('\n')[0] : t.description,
      required: t.inputSchema.required,
      properties: Object.keys(t.inputSchema.properties),
      ...(t._meta?.wait ? { wait: true } : {}),
    })));
    return;
  }

  const definition = backend.catalog.find(t => t.name === command);
  if (!definition) {
    throw new CliError('UNKNOWN_COMMAND', 'Unknown or unavailable command: ' + command,
      'Run mediagraph list-tools to check the current grant.');
  }
  const { flags, rest: toolArgs } = stripGlobalFlags(rest, definition.inputSchema.properties);
  let parsed;
  try {
    parsed = parseToolArgs(definition, toolArgs);
  } catch (e) {
    if (e instanceof ArgParseError) throw new CliError('BAD_ARGS', e.message, 'See mediagraph ' + command + ' --help');
    throw e;
  }
  if (parsed.help) {
    process.stdout.write(helpFor(definition) + '\n');
    return;
  }
  const { args } = parsed;
  for (const value of [flags.limit, flags.waitTimeoutMs, flags.waitPollMs]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) {
      throw new CliError('BAD_ARGS', 'Limits and polling intervals must be positive.');
    }
  }
  if (flags.wait) validateWaitArguments(definition, args);
  await backend.prepare?.(definition, flags);
  const start = performance.now();
  const run = (a: Record<string, unknown>) => backend.call(command, a);
  if (flags.dryRun) {
    const plan = backend.preview ? backend.preview(definition, args) : await run(args);
    writeOutput(plan, definition, flags, performance.now() - start, { dryRun: true });
    return;
  }

  const paginated = flags.all && isPaginated(definition);
  let body = paginated
    ? await paginate(args, run, {
      limit: flags.limit, perPage: pageMaximum(definition, 'per_page'), maxPage: pageMaximum(definition, 'page'),
    })
    : await run(args);

  const waited = flags.wait && !!definition._meta?.wait;
  if (waited) {
    try {
      body = await waitForTerminal(definition, body, (name, args) => backend.call(name, args),
        { timeoutMs: flags.waitTimeoutMs ?? 600_000, pollMs: flags.waitPollMs });
    } catch (e) {
      // Job creation already succeeded. Report the receipt even if the poll
      // lost its grant, was rate limited, or returned an unexpected shape.
      const detail = e instanceof WaitTimeout ? 'timed out after ' + e.elapsedMs + 'ms' : 'failed';
      throw new CliError(e instanceof CliError ? e.code : 'TOOL_ERROR',
        'Job already submitted. Status check ' + detail + '.',
        'Check the submitted job before taking further action. Do not repeat the write.',
        { submitted: body, pollTool: definition._meta?.wait?.pollTool,
          ...(e instanceof WaitTimeout && { lastState: e.lastState }),
          ...(e instanceof CliError && { pollError: e.message, pollContext: e.context }) });
    }
  }
  writeOutput(body, definition, flags, performance.now() - start, { paginated, waited });
}

function writeOutput(
  body: unknown,
  definition: ToolDefinition,
  flags: GlobalFlags,
  durationMs: number,
  extra: { dryRun?: boolean; waited?: boolean; paginated?: boolean } = {},
): void {
  if (!flags.envelope) {
    emit(body);
    return;
  }
  const env: Envelope = {
    ok: true,
    tool: definition.name,
    data: body,
    meta: {
      duration_ms: Math.round(durationMs),
      ...(extra.dryRun ? { dry_run: true } : {}),
      ...(extra.waited ? { waited: true } : {}),
      ...(extra.paginated ? { paginated: true } : {}),
    },
  };
  emit(env);
}
