import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CliError, classify, exitCodeFor, emitError } from './errors.js';
import { checkForUpdates, checkForUpdatesNow, printUpdateBannerIfTTY } from './update_check.js';

const HELP = `Mediagraph CLI

Commands come from your hosted MCP connection and its approved permissions.

  mediagraph auth login                    Choose an organization and permissions
  mediagraph auth login --read-only        Limit the picker to read permissions
  mediagraph auth login --scope <CSV>      Limit choices, e.g. asset:read,tag:write
  mediagraph auth login --scope mcp:read   Fixed read connector (mcp:full for full access)
  mediagraph auth status | logout          Inspect or clear your local login
  mediagraph list-tools [--brief]          List available commands
  mediagraph search-tools <query>          Find tools by keyword [--limit N]
  mediagraph <tool> --help                 Show the current tool's flags
  mediagraph <tool> [flags | --json OBJ]   Invoke a tool and print JSON
  mediagraph upload_file --file_path PATH  Stream a file [--checkpoint FILE | --resume FILE]
  mediagraph serve --hosted                Bridge stdio to the hosted server
  mediagraph skills [name|list|all]        Show agent recipes
  mediagraph skill                         Show the bundled guide
  mediagraph --version | update            Show version or check for updates

  --all [--limit N]                        Collect pages of a read tool
  --dry-run                                Preview the call after discovery
  --wait [--wait-timeout SEC]              Wait for supported jobs
  --envelope                               Include timing and command metadata

Hosted settings:
  MEDIAGRAPH_MCP_URL                       Defaults to https://mediagraph.io/mcp
  MEDIAGRAPH_MCP_CLIENT_ID                 Registered connector ID for hosted login
  MEDIAGRAPH_MCP_CLIENT_SECRET             Secret for login and refresh in trusted environments
  MEDIAGRAPH_MCP_REDIRECT_PORT             Defaults to http://127.0.0.1:52585/callback
  MEDIAGRAPH_MCP_ACCESS_TOKEN              Optional hosted bearer for automation
  MEDIAGRAPH_CONFIG_DIR                    Hosted token and update cache directory
  MEDIAGRAPH_NO_UPDATE_CHECK               Set to 1 to disable the update check

Compatibility:
  mediagraph sync ... | watch <type> <id>  Local operations using separate REST credentials
  mediagraph serve                         Keep existing desktop stdio configurations
  MEDIAGRAPH_BACKEND=legacy                Use the existing REST client, including auth login
  MEDIAGRAPH_PAT + MEDIAGRAPH_ORGANIZATION_ID select REST for existing scripts.
  REST endpoint or OAuth client overrides also select REST.
  Set MEDIAGRAPH_BACKEND to hosted or legacy when both are configured.`;

export async function runCli(argv: string[]): Promise<void> {
  try {
    const selected = backend(argv);
    if (argv[0] !== 'serve') printUpdateBannerIfTTY(checkForUpdates(readPackageVersion()));
    await dispatch(argv, selected);
  } catch (e) {
    const error = classify(e);
    emitError(error);
    process.exitCode = exitCodeFor(error.code);
  }
}

// Choose the transport before doing any network I/O. Never retry a failed
// hosted operation via the old API, even if another login exists on disk.
type Backend = 'hosted' | 'legacy';

function backend([command, flag]: string[]): Backend {
  const env = process.env;
  const mode = env.MEDIAGRAPH_BACKEND;
  if (mode !== undefined && mode !== 'hosted' && mode !== 'legacy') {
    throw new CliError('CONFIG_ERROR', 'MEDIAGRAPH_BACKEND must be hosted or legacy.');
  }
  if (command === 'serve' && flag === '--hosted') {
    if (mode === 'legacy') throw new CliError('CONFIG_ERROR', 'serve --hosted conflicts with MEDIAGRAPH_BACKEND=legacy.');
    return 'hosted';
  }
  if (mode === 'hosted') return mode;

  const pat = env.MEDIAGRAPH_PAT;
  const org = env.MEDIAGRAPH_ORGANIZATION_ID;
  const patConfigured = pat !== undefined || org !== undefined;
  const legacy = patConfigured || env.MEDIAGRAPH_API_URL || env.MEDIAGRAPH_OAUTH_URL ||
    env.MEDIAGRAPH_CLIENT_ID || env.MEDIAGRAPH_CLIENT_SECRET || env.MEDIAGRAPH_REDIRECT_PORT;
  const hosted = env.MEDIAGRAPH_MCP_URL !== undefined || env.MEDIAGRAPH_MCP_ACCESS_TOKEN !== undefined ||
    env.MEDIAGRAPH_MCP_CLIENT_ID !== undefined || env.MEDIAGRAPH_MCP_CLIENT_SECRET !== undefined ||
    env.MEDIAGRAPH_MCP_REDIRECT_PORT !== undefined;
  if (!mode && legacy && hosted) {
    throw new CliError('CONFIG_ERROR', 'Both REST and MCP settings found. Set MEDIAGRAPH_BACKEND explicitly.');
  }
  if (patConfigured && (!pat?.trim() || !org || !/^[1-9]\d*$/.test(org) || !Number.isSafeInteger(Number(org)))) {
    throw new CliError('CONFIG_ERROR', 'Set MEDIAGRAPH_PAT and a numeric MEDIAGRAPH_ORGANIZATION_ID together.');
  }
  if (mode === 'legacy' || legacy) return 'legacy';
  if (hosted) return 'hosted';
  return ['serve', 'sync', 'watch'].includes(command) ? 'legacy' : 'hosted';
}

async function dispatch(argv: string[], selected: Backend): Promise<void> {
  const [command, ...rest] = argv;
  if (!command || ['--help', '-h', 'help'].includes(command)) {
    process.stdout.write(HELP + '\n');
    return;
  }
  if (['--version', '-v', 'version'].includes(command)) {
    process.stdout.write(readPackageVersion() + '\n');
    return;
  }
  if (command === 'update' || command === 'check-update') {
    process.stdout.write(JSON.stringify(await checkForUpdatesNow(readPackageVersion()), null, 2) + '\n');
    return;
  }
  if (command === 'skill' || command === 'skills') {
    const recipes = await import('./skill.js');
    return command === 'skill' ? recipes.runSkillCli(rest) : recipes.runSkillsCli(rest);
  }
  if (command === 'sync' || command === 'watch') {
    if (selected === 'hosted') {
      throw new CliError('CONFIG_ERROR', command + ' uses REST. Select MEDIAGRAPH_BACKEND=legacy and use a separate REST login or PAT.');
    }
    if (command === 'sync') return (await import('./sync.js')).runSyncCli(rest);
    const { Runtime } = await import('../core/runtime.js');
    const runtime = new Runtime(undefined, 'cli');
    if (!(await runtime.getAuth())) throw new CliError('AUTH_REQUIRED', 'Use MEDIAGRAPH_BACKEND=legacy mediagraph auth login for watch.');
    return (await import('./watch.js')).runWatchCli(rest, runtime);
  }
  if (command === 'serve') {
    if (rest.length && (rest.length !== 1 || rest[0] !== '--hosted')) throw new CliError('BAD_ARGS', 'Usage: mediagraph serve [--hosted]');
    if (selected === 'hosted') {
      return (await import('../hosted-server.js')).runHostedServer();
    }
    return (await import('../server.js')).runServer();
  }

  const auth = ['auth', 'login', 'logout', 'status'].includes(command);
  if (selected === 'legacy') {
    const legacy = await import('./legacy.js');
    if (auth || command === 'whoami') return legacy.runLegacyAuth(command, rest);
    const { runCommand } = await import('./commands.js');
    return runCommand(legacy.createLegacyBackend(), command, rest);
  }
  const hosted = await import('./hosted.js');
  if (auth) return hosted.runHostedAuth(command, rest);
  return hosted.runHostedCommand(command, rest);
}

/**
 * Read the package version from disk. We resolve relative to the running
 * dist/index.js so the same code works whether installed via global npm,
 * an asdf shim, or a local dev build.
 */
function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', 'package.json'),       // production: dist/index.js → ../package.json
    join(here, '..', '..', 'package.json'), // chunked build: dist/chunk-*.js → ../../
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const pkg = JSON.parse(readFileSync(path, 'utf-8')) as { name?: string; version?: string };
      // Guard against finding some unrelated package.json on the way up.
      if (pkg.name === '@mediagraph/cli' && pkg.version) return pkg.version;
    } catch { /* keep looking */ }
  }
  return 'unknown';
}
