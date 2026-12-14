/** Local file access belongs to explicit CLI invocations only, never the MCP server. */
import { open, readFile, stat, unlink } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { uploadHostedFile, type HostedUploadCheckpoint, type HostedUploadOptions } from '../api/hosted-upload.js';
import type { ToolDefinition } from '../tools/shared.js';
import { CliError } from './errors.js';

type HostedClient = Pick<Client, 'callTool'>;
type Fields = Record<string, unknown>;
const commands = ['upload_file', 'upload_files', 'add_asset_version'];
const multipart = ['start_multipart_upload', 'sign_multipart_upload_parts', 'complete_multipart_upload'];
const sessionTools = ['create_upload_session', 'set_upload_done'];
const localKeys = ['file_path', 'file_paths', 'checkpoint', 'resume'];

function available(catalog: ToolDefinition[], names: string[]): boolean {
  return names.every(name => catalog.some(tool => tool.name === name));
}

/** Decorate a copy for help and parsing. Keep the discovered wire schemas intact. */
export function localFileDefinition(tool: ToolDefinition, catalog: ToolDefinition[]): ToolDefinition {
  const { name, inputSchema } = tool;
  if (!commands.includes(name) || !available(catalog, [name, ...multipart])) return tool;
  const properties = { ...inputSchema.properties };
  const resumable = name !== 'upload_files' && available(catalog, ['get_multipart_upload']);
  if (name === 'upload_files') {
    properties.file_paths = {
      type: 'array', items: { type: 'string' }, literalPaths: true,
      description: 'Local files to stream in one session instead of --files. Repeat the flag for more files.' +
        (available(catalog, sessionTools) ? '' : ' Requires --upload_guid.'),
    };
  } else {
    properties.file_path = { type: 'string', description: 'Local file to stream instead of --filename and --file_data.' };
    if (resumable) {
      properties.checkpoint = { type: 'string', description: 'Write a new local transfer checkpoint before sending bytes.' };
      properties.resume = { type: 'string', description: 'Read a checkpoint with the unchanged --file_path. Omit destination and content type.' };
    }
  }
  const required = inputSchema.required.filter(key =>
    !['filename', 'file_data', 'files'].includes(key) && !(key === 'id' && resumable));
  const usage = name === 'add_asset_version' ? ' Supply --id unless resuming.' : '';
  return { ...tool, description: tool.description + ' Local files use multipart upload.' + usage,
    inputSchema: { ...inputSchema, properties, required } };
}

export function isLocalFileCall(name: string, args: Fields): boolean {
  const local = (value: unknown) => !!value && typeof value === 'object' &&
    (localKeys.some(key => Object.hasOwn(value, key)) ||
      ('filename' in value && typeof value.filename === 'string' && /[/\\]/.test(value.filename)));
  return commands.includes(name) && (local(args) || (Array.isArray(args.files) && args.files.some(local)));
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CliError('BAD_ARGS', message);
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

async function readCheckpoint(path: string, command: string): Promise<HostedUploadCheckpoint> {
  try {
    const info = await stat(path);
    if (info.isFile() && info.size <= 4096) {
      const data = JSON.parse(await readFile(path, 'utf8'));
      if ((data.command === undefined || data.command === command) && Number.isFinite(data.mtimeMs) &&
          typeof data.transferId === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(data.transferId)) {
        return { transferId: data.transferId, mtimeMs: data.mtimeMs };
      }
    }
  } catch { /* Never echo checkpoint contents. */ }
  throw new CliError('BAD_ARGS', 'Expected a readable transfer checkpoint for this command.');
}

async function uploadOne(client: HostedClient, command: string, path: string, args: Fields, options: HostedUploadOptions) {
  if (args.resume !== undefined) options.resume = await readCheckpoint(args.resume as string, command);
  // Reserve a new checkpoint before creating a remote transfer. Never truncate a file.
  const checkpoint = args.checkpoint as string | undefined;
  const output = checkpoint ? await open(checkpoint, 'wx', 0o600).catch(() => {
    throw new CliError('BAD_ARGS', 'Cannot create --checkpoint. Choose a new, writable path.');
  }) : undefined;
  let transfer = options.resume;
  try {
    const receipt = await uploadHostedFile(client, path, { ...options, onTransfer: async data => {
      transfer = data;
      if (output) await output.writeFile(JSON.stringify({ ...data, command }));
    } });
    const { transferId, asset, versionId, dataVersionNumber, uploadId, uploadGuid, contributionId, submission } = receipt;
    const version = { transfer_id: transferId, version_id: versionId, data_version_number: dataVersionNumber };
    if (command === 'add_asset_version') return { ...version, ...asset, filename: basename(path) };
    return { ...version, asset: { ...asset, filename: basename(path) }, upload_id: uploadId,
      upload_guid: uploadGuid, contribution_id: contributionId, submission };
  } catch (error) {
    throw new CliError('TOOL_ERROR', error instanceof Error ? error.message : 'Upload failed.',
      'Check transfer status before retrying.', transfer && { transfer_id: transfer.transferId, checkpoint: { ...transfer, command } });
  } finally {
    await output?.close();
    if (output && checkpoint && !transfer) await unlink(checkpoint);
  }
}

async function sessionCall(client: HostedClient, name: string, args: Fields) {
  const response = await client.callTool({ name, arguments: args }).catch(() => null);
  const data = response?.structuredContent;
  if (response?.isError || !data || typeof data !== 'object') {
    throw new CliError('TOOL_ERROR', name + ' failed. Check the upload session before retrying.');
  }
  return data as Fields;
}

async function uploadBatch(client: HostedClient, paths: string[], options: HostedUploadOptions) {
  const ownsSession = options.uploadGuid === undefined;
  let { uploadGuid, contributionId } = options;
  let uploadId: number | undefined;
  if (ownsSession) {
    const session = await sessionCall(client, 'create_upload_session', contributionId ? { contribution_id: contributionId } : {});
    if (!positive(session.id) || !identifier(session.guid)) {
      throw new CliError('TOOL_ERROR', 'Invalid upload session. Check the session before retrying.');
    }
    uploadGuid = session.guid;
    uploadId = session.id;
  }

  const results: Fields[] = [];
  const progress = () => ({ upload_guid: uploadGuid, upload_id: uploadId, contribution_id: contributionId, results });
  for (const path of paths) {
    let transfer: HostedUploadCheckpoint | undefined;
    try {
      const receipt = await uploadHostedFile(client, path, { uploadGuid, onTransfer: data => { transfer = data; } });
      if (receipt.uploadGuid !== uploadGuid || receipt.submission !== 'open' ||
          (uploadId !== undefined && receipt.uploadId !== uploadId)) throw new Error('Unexpected session receipt.');
      uploadId = receipt.uploadId;
      contributionId ??= receipt.contributionId ?? undefined;
      results.push({ filename: basename(path), success: true, transfer_id: receipt.transferId,
        asset_id: receipt.asset.id, asset_guid: receipt.asset.guid });
    } catch {
      throw new CliError('TOOL_ERROR', 'Batch stopped. No submission was requested.',
        'Check the failed transfer before retrying. Do not replay completed files.',
        { ...progress(), failed_file: basename(path), transfer_id: transfer?.transferId,
          checkpoint: transfer && { ...transfer, command: 'upload_file' } });
    }
  }

  if (!ownsSession) return { ...progress(), submission: 'open' };
  try {
    const { submission } = await sessionCall(client, 'set_upload_done', { id: uploadId });
    if (submission !== 'requested' && submission !== 'automatic' && submission !== 'requirements_pending') {
      throw new Error('Invalid submission receipt.');
    }
    return { ...progress(), submission };
  } catch {
    throw new CliError('TOOL_ERROR', 'Files uploaded. Submission could not be confirmed.',
      'Check the upload session before retrying submission. Do not replay completed files.', progress());
  }
}

export async function runLocalFileCall(client: HostedClient, catalog: ToolDefinition[], name: string, args: Fields): Promise<unknown> {
  const batch = name === 'upload_files';
  const revision = name === 'add_asset_version';
  const resume = args.resume !== undefined;
  const helpers = [name, ...multipart];
  if (resume || args.checkpoint !== undefined) helpers.push('get_multipart_upload');
  if (batch && args.upload_guid === undefined) helpers.push(...sessionTools);
  if (!commands.includes(name) || !available(catalog, helpers)) {
    throw new CliError('INSUFFICIENT_SCOPE', 'The connected organization did not grant the tools needed for this upload.');
  }

  // --json can contain fields outside the schema. Never forward the supplied object.
  const allowed = batch ? ['file_paths'] : ['file_path', 'checkpoint', 'resume'];
  if (!resume) allowed.push(...(revision ? ['id', 'file_size', 'content_type'] : ['upload_guid', 'contribution_id']));
  check(Object.keys(args).every(key => allowed.includes(key)), 'Unexpected arguments for this local upload. Use one file mode and destination.');
  check(args.checkpoint === undefined || (!resume && nonempty(args.checkpoint)), 'Use --checkpoint with a new local transfer only.');
  check(!resume || nonempty(args.resume), '--resume requires a checkpoint path.');

  const options: HostedUploadOptions = {};
  if (revision && !resume) {
    check(positive(args.id) || identifier(args.id), 'Supply an asset --id for a new version.');
    options.assetId = args.id;
    if (args.content_type !== undefined) {
      check(typeof args.content_type === 'string' && /^[\w.+-]{1,127}\/[\w.+-]{1,127}$/.test(args.content_type), 'Invalid --content_type.');
      options.contentType = args.content_type;
    }
  } else if (args.upload_guid !== undefined) {
    check(identifier(args.upload_guid) && args.contribution_id === undefined, 'Choose one valid --upload_guid or --contribution_id.');
    options.uploadGuid = args.upload_guid;
  } else if (args.contribution_id !== undefined) {
    check(positive(args.contribution_id), 'Expected a positive --contribution_id.');
    options.contributionId = args.contribution_id;
  }

  // Validate the entire batch before opening a session or transferring any bytes.
  const paths = batch ? args.file_paths : [args.file_path];
  check(Array.isArray(paths) && paths.length && paths.every(nonempty), 'Provide a local file path for every file.');
  for (const path of paths) {
    const filename = basename(path);
    check(!/[\\:\x00-\x1f\x7f]/.test(filename) && filename === filename.trim() && filename.length <= 255, 'Invalid local filename.');
    const info = await stat(path).catch(() => null);
    check(info && info.isFile() && info.size > 0, 'Expected a nonempty local file: ' + filename);
    check(args.file_size === undefined || args.file_size === info.size, '--file_size does not match the local file.');
  }
  return batch ? uploadBatch(client, paths, options) : uploadOne(client, name, paths[0], args, options);
}
