import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { helpFor, parseToolArgs } from '../cli/args.js';
import { isLocalFileCall, localFileDefinition, runLocalFileCall } from '../cli/hosted-files.js';
import type { ToolDefinition } from '../tools/shared.js';
import { uploadTools } from '../tools/uploads.js';

const definition = (name: string, required: string[] = []): ToolDefinition => ({
  name, description: 'Hosted ' + name,
  inputSchema: { type: 'object', required, properties: Object.fromEntries(required.map(key => [key, { type: 'string' }])) },
});
const single = definition('upload_file', ['file_data', 'filename']);
const batch = definition('upload_files', ['files']);
const revision = definition('add_asset_version', ['id', 'file_data', 'filename']);
const catalog = [single, batch, revision, ...[
  'start_multipart_upload', 'sign_multipart_upload_parts', 'complete_multipart_upload',
  'get_multipart_upload', 'create_upload_session', 'set_upload_done',
].map(name => definition(name))];
const without = (...names: string[]) => catalog.filter(tool => !names.includes(tool.name));
const transfer = 'a1b2c3d4-a1b2-4e56-8234-123456789abc';
const signed = 'https://files.s3.us-east-1.amazonaws.com/key?uploadId=u&X-Amz-Signature=secret&partNumber=1';
type Fields = Record<string, unknown>;

describe('hosted CLI local file adapters', () => {
  let dir: string, one: string, two: string, checkpoint: string;
  let client: Pick<Client, 'callTool'>;
  let calls: Array<{ name: string; args: Fields }>;
  let failure: string | undefined;
  let automatic: boolean;
  let uploads: number;
  const names = () => calls.map(call => call.name);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mg-cli-upload-'));
    one = join(dir, 'one.mov');
    two = join(dir, 'two.mov');
    checkpoint = join(dir, 'transfer.json');
    await writeFile(one, 'file one');
    await writeFile(two, 'file two');
    uploads = 0;
    calls = [];
    failure = undefined;
    automatic = false;
    let start: Fields = {};
    let receipt: Fields = {};
    const ok = (structuredContent: Fields) => ({ content: [], structuredContent });
    client = {
      async callTool({ name, arguments: args = {} }) {
        calls.push({ name, args });
        if (name === failure) return { isError: true, content: [{ type: 'text', text: signed }] };
        switch (name) {
          case 'create_upload_session': return ok({ id: 42, guid: 'session', aws_key: 'private' });
          case 'set_upload_done': return ok({ submission: automatic ? 'automatic' : 'requirements_pending' });
          case 'start_multipart_upload':
            uploads++;
            start = { ...args, transfer_id: transfer, part_size: 1024, part_count: 1 };
            receipt = { ...start, state: 'uploading', uploaded_parts: [] };
            return ok(start);
          case 'get_multipart_upload': return ok(receipt);
          case 'sign_multipart_upload_parts':
            return ok({ parts: [{ part_number: 1, offset: 0, length: start.file_size, url: signed }] });
          case 'complete_multipart_upload':
            receipt = {
              ...start, state: 'completed', asset: { id: uploads, guid: 'asset' + uploads }, version_id: 5,
              data_version_number: start.asset_id ? 2 : 1,
              ...(!start.asset_id && { upload_id: 42, upload_guid: 'session', contribution_id: 8,
                submission: start.upload_guid ? 'open' : automatic ? 'automatic' : 'requested' }),
            };
            return ok(receipt);
          default: throw new Error('Unexpected tool ' + name);
        }
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response()));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it('decorates only CLI help and parsing, with inline forms left on the wire path', () => {
    const adapted = localFileDefinition(single, catalog);
    expect(helpFor(adapted)).toContain('--checkpoint');
    expect(helpFor(single)).not.toContain('--file_path');
    expect(single.inputSchema.required).toEqual(['file_data', 'filename']);
    const { args } = parseToolArgs(adapted, ['--file_path', one, '--checkpoint', checkpoint]);
    expect(isLocalFileCall(single.name, args)).toBe(true);
    expect(parseToolArgs(localFileDefinition(batch, catalog), ['--file_paths', one, '--file_paths', two]).args)
      .toEqual({ file_paths: [one, two] });
    expect(isLocalFileCall(single.name, { filename: 'image', file_data: 'dGVzdA==' })).toBe(false);
    expect(isLocalFileCall(revision.name, { id: 5, filename: 'image', file_data: 'dGVzdA==' })).toBe(false);
    expect(isLocalFileCall(batch.name, { files: [{ filename: 'image', file_data: 'dGVzdA==' }] })).toBe(false);
    expect(isLocalFileCall(batch.name, { files: [{ file_path: one }] })).toBe(true);
    expect(isLocalFileCall(single.name, { filename: one, file_data: 'dGVzdA==' })).toBe(true);
    expect(isLocalFileCall('get_asset', { file_path: one })).toBe(false);
    expect(calls).toEqual([]);
  });

  it('preserves existing REST upload scripts using CSV or JSON array flags', () => {
    const legacy = uploadTools.definitions.find(t => t.name === 'upload_files')!;
    const paths = ['a.jpg', 'b.mov'];
    for (const value of [paths.join(','), JSON.stringify(paths)]) {
      expect(parseToolArgs(legacy, ['--file_paths', value]).args.file_paths).toEqual(paths);
    }
  });

  it('treats each --file_paths value literally and accepts multiple explicit paths', async () => {
    const path = join(dir, 'one,two.mov');
    await writeFile(path, 'file with a comma');
    const tool = localFileDefinition(batch, catalog);
    const { args } = parseToolArgs(tool, ['--file_paths', path]);
    expect(args.file_paths).toEqual([path]);
    await runLocalFileCall(client, catalog, batch.name, args);
    expect(uploads).toBe(1);
    expect(calls.find(call => call.name === 'start_multipart_upload')?.args.filename).toBe('one,two.mov');
    const paths = [path, '[draft],final.mov'];
    expect(parseToolArgs(tool, ['--file_paths', paths[0], '--file_paths=' + paths[1]]).args.file_paths).toEqual(paths);
    expect(parseToolArgs(tool, ['--json', JSON.stringify({ file_paths: paths })]).args.file_paths).toEqual(paths);
  });

  it('checks grants in discovery and again at execution, including JSON arguments', async () => {
    expect(localFileDefinition(single, without('sign_multipart_upload_parts'))).toBe(single);
    expect(helpFor(localFileDefinition(single, without('get_multipart_upload')))).not.toContain('--resume');
    for (const missing of ['start_multipart_upload', 'complete_multipart_upload', 'set_upload_done', 'upload_files']) {
      await expect(runLocalFileCall(client, without(missing), batch.name, { file_paths: [one] }))
        .rejects.toMatchObject({ code: 'INSUFFICIENT_SCOPE' });
    }
    expect(calls).toEqual([]);
  });

  it('preflights the whole batch, rejects mixed modes and never clobbers a checkpoint', async () => {
    await writeFile(checkpoint, 'existing');
    const run = (args: Fields, name = single.name) => runLocalFileCall(client, catalog, name, args);
    for (const args of [
      { file_path: one, file_data: 'data' }, { file_path: one, upload_guid: 'session', contribution_id: 8 },
      { file_path: one, checkpoint }, { file_path: one, resume: checkpoint }, { file_path: one, upload_guid: two },
      { file_path: one, resume: checkpoint, contribution_id: 8 }, { checkpoint },
    ]) await expect(run(args)).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(run({ file_paths: [one, dir] }, batch.name)).rejects.toMatchObject({ code: 'BAD_ARGS' });
    await expect(run({ file_path: one }, revision.name)).rejects.toMatchObject({ code: 'BAD_ARGS' });
    expect(await readFile(checkpoint, 'utf8')).toBe('existing');
    expect(calls).toEqual([]);
  });

  it('persists a private checkpoint before streaming and resumes a completed transfer without replay', async () => {
    let saved = '';
    vi.stubGlobal('fetch', vi.fn(async () => {
      saved = await readFile(checkpoint, 'utf8');
      return new Response();
    }));
    const result = await runLocalFileCall(client, catalog, single.name, { file_path: one, contribution_id: 8, checkpoint });
    expect(result).toMatchObject({ asset: { id: 1, filename: 'one.mov' }, upload_guid: 'session', submission: 'requested' });
    expect(JSON.parse(saved)).toMatchObject({ transferId: transfer, mtimeMs: (await stat(one)).mtimeMs });
    expect((await stat(checkpoint)).mode & 0o777).toBe(0o600);
    expect(saved).not.toContain(dir);
    expect(calls[0].args).toEqual({ filename: 'one.mov', file_size: 8, contribution_id: 8 });
    await expect(runLocalFileCall(client, catalog, single.name, { file_path: one, resume: checkpoint })).resolves.toEqual(result);
    expect(names()).toEqual(['start_multipart_upload', 'sign_multipart_upload_parts', 'complete_multipart_upload', 'get_multipart_upload']);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(calls)).not.toContain(dir);
  });

  it('starts a revision using the asset ID and no upload session', async () => {
    const args = { file_path: one, id: 1, file_size: 8, content_type: 'video/quicktime', checkpoint };
    await expect(runLocalFileCall(client, catalog, revision.name, args))
      .resolves.toMatchObject({ id: 1, filename: 'one.mov', data_version_number: 2, version_id: 5 });
    expect(calls[0].args).toEqual({ asset_id: 1, filename: 'one.mov', file_size: 8, content_type: 'video/quicktime' });
    await expect(runLocalFileCall(client, catalog, single.name, { file_path: one, resume: checkpoint }))
      .rejects.toMatchObject({ code: 'BAD_ARGS' });
    expect(names()).toEqual(['start_multipart_upload', 'sign_multipart_upload_parts', 'complete_multipart_upload']);
  });

  it('recovers an interrupted append from disk without opening or submitting another session', async () => {
    failure = 'sign_multipart_upload_parts';
    await expect(runLocalFileCall(client, catalog, single.name, { file_path: one, checkpoint, upload_guid: 'session' }))
      .rejects.toMatchObject({ code: 'TOOL_ERROR', context: { transfer_id: transfer } });
    failure = undefined;
    await expect(runLocalFileCall(client, catalog, single.name, { file_path: one, resume: checkpoint }))
      .resolves.toMatchObject({ asset: { id: 1 }, upload_guid: 'session', submission: 'open' });
    expect(names()).toEqual(['start_multipart_upload', 'sign_multipart_upload_parts', 'get_multipart_upload',
      'sign_multipart_upload_parts', 'complete_multipart_upload']);
    expect(calls[2].args).toEqual({ transfer_id: transfer });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('creates one contribution session and submits it once after all files finish', async () => {
    const result = await runLocalFileCall(client, catalog, batch.name, { file_paths: [one, two], contribution_id: 8 });
    expect(result).toMatchObject({ upload_id: 42, contribution_id: 8, submission: 'requirements_pending',
      results: [{ asset_id: 1, filename: 'one.mov' }, { asset_id: 2, filename: 'two.mov' }] });
    expect(calls[0]).toEqual({ name: 'create_upload_session', args: { contribution_id: 8 } });
    expect(calls.filter(call => call.name === 'start_multipart_upload').map(call => call.args))
      .toEqual(['one.mov', 'two.mov'].map(filename => ({ filename, file_size: 8, upload_guid: 'session' })));
    expect(calls.at(-1)).toEqual({ name: 'set_upload_done', args: { id: 42 } });
    expect(names().filter(name => name === 'set_upload_done')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('keeps caller-owned sessions open without needing create or submit permissions', async () => {
    const scoped = without('create_upload_session', 'set_upload_done');
    await expect(runLocalFileCall(client, scoped, batch.name, { file_paths: [one], upload_guid: 'session' }))
      .resolves.toMatchObject({ upload_id: 42, submission: 'open' });
    expect(calls[0].args.upload_guid).toBe('session');
    expect(names()).toEqual(['start_multipart_upload', 'sign_multipart_upload_parts', 'complete_multipart_upload']);
  });

  it('accepts automatic submission for new, resumed and batched uploads without replaying files', async () => {
    automatic = true;
    const first = await runLocalFileCall(client, catalog, single.name, { file_path: one, checkpoint });
    expect(first).toMatchObject({ submission: 'automatic' });
    await expect(runLocalFileCall(client, catalog, single.name, { file_path: one, resume: checkpoint })).resolves.toEqual(first);
    await expect(runLocalFileCall(client, catalog, batch.name, { file_paths: [one, two] }))
      .resolves.toMatchObject({ submission: 'automatic', results: [{ asset_id: 2 }, { asset_id: 3 }] });
    expect(names().filter(name => name === 'set_upload_done')).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('stops a partial batch without submitting or replaying files and reports completed receipts', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (uploads === 2) failure = 'complete_multipart_upload';
      return new Response();
    }));
    await expect(runLocalFileCall(client, catalog, batch.name, { file_paths: [one, two, one] }))
      .rejects.toMatchObject({ code: 'TOOL_ERROR', context: { upload_id: 42, upload_guid: 'session',
        results: [{ asset_id: 1 }], failed_file: 'two.mov', transfer_id: transfer,
        checkpoint: { command: 'upload_file', transferId: transfer } } });
    expect(uploads).toBe(2);
    expect(names().filter(name => name === 'complete_multipart_upload')).toHaveLength(2);
    expect(names()).not.toContain('set_upload_done');
  });

  it('reports all receipts on ambiguous submission without retrying it or exposing remote errors', async () => {
    failure = 'set_upload_done';
    const result = await runLocalFileCall(client, catalog, batch.name, { file_paths: [one] }).catch(error => error);
    expect(result).toMatchObject({ code: 'TOOL_ERROR', context: { results: [{ asset_id: 1 }] } });
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(names().filter(name => name === 'set_upload_done')).toHaveLength(1);
  });
});
