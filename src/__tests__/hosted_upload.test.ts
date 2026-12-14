import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadHostedFile, type HostedUploadCheckpoint } from '../api/hosted-upload.js';

const partSize = 300 * 1024;
const bytes = Buffer.concat([Buffer.alloc(partSize, 1), Buffer.alloc(partSize, 2), Buffer.alloc(13, 3)]);
const transferId = 'a1b2c3d4-a1b2-4e56-8234-123456789abc';
const transfer = {
  transfer_id: transferId, part_size: partSize, part_count: 3,
  file_size: bytes.length, filename: 'video.mp4',
};
const asset = { id: 12, guid: 'abc' };
const completed = { ...transfer, state: 'completed', asset, version_id: 42, data_version_number: 1 };
const resultIds = { transferId, asset, versionId: 42, dataVersionNumber: 1 };
const signed = 'https://files.s3.us-east-1.amazonaws.com/key?uploadId=u&X-Amz-Signature=secret';
type Fields = Record<string, unknown>;

describe('hosted multipart upload through the MCP SDK', () => {
  let dir: string;
  let path: string;
  let client: Client;
  let resume: HostedUploadCheckpoint;
  let status: Fields;
  let overridePart: Fields;
  let calls: { name: string; args: Fields }[];
  let puts: { url: URL; init: RequestInit; chunks: Buffer[] }[];
  let replies: (number | Error)[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mg-hosted-'));
    path = join(dir, transfer.filename);
    await writeFile(path, bytes);
    resume = { transferId, mtimeMs: (await stat(path)).mtimeMs };
    status = { ...transfer, state: 'uploading', uploaded_parts: [2] };
    overridePart = {};
    calls = [];
    puts = [];
    replies = [];

    // Exercise SDK negotiation and structured results without OAuth or network calls.
    const [local, remote] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'agent', version: '1' });
    const server = new Server({ name: 'hosted', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(CallToolRequestSchema, ({ params: { name, arguments: args = {} } }) => {
      calls.push({ name, args });
      const result = (structuredContent: Fields) => ({ content: [], structuredContent });
      switch (name) {
        case 'start_multipart_upload': return result(transfer);
        case 'get_multipart_upload': return result(status);
        case 'complete_multipart_upload': return result({ ...completed, ...status, state: 'completed' });
        case 'sign_multipart_upload_parts':
          return result({
            parts: Array.from({ length: Number(args.count) }, (_, i) => {
              const number = Number(args.first_part) + i;
              const offset = (number - 1) * Number(status.part_size);
              return {
                part_number: number, offset, length: Math.min(Number(status.part_size), Number(status.file_size) - offset),
                url: signed + '&partNumber=' + number + '&request=' + calls.length, ...overridePart,
              };
            }),
          });
        default: throw new Error('Unexpected MCP call');
      }
    });
    await server.connect(remote);
    await client.connect(local);
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      const chunks: Buffer[] = [];
      for await (const chunk of init.body as AsyncIterable<Buffer>) chunks.push(chunk);
      puts.push({ url, init, chunks });
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return new Response('secret storage error', { status: reply ?? 200 });
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('streams a file larger than the MCP limit with exact lengths and only metadata in tool calls', async () => {
    const onTransfer = vi.fn(async () => { expect(puts).toHaveLength(0); });
    const result = await uploadHostedFile(client, path, { contentType: 'video/mp4', assetId: 12, onTransfer });
    expect(result).toEqual(resultIds);
    expect(onTransfer).toHaveBeenCalledWith(resume);
    expect(calls).toEqual([
      { name: 'start_multipart_upload', args: {
        filename: 'video.mp4', file_size: bytes.length, content_type: 'video/mp4', asset_id: 12,
      } },
      { name: 'sign_multipart_upload_parts', args: { transfer_id: transferId, first_part: 1, count: 3 } },
      { name: 'complete_multipart_upload', args: { transfer_id: transferId } },
    ]);
    expect(puts).toHaveLength(3);
    expect(Buffer.concat(puts.flatMap(put => put.chunks)).equals(bytes)).toBe(true);
    expect(puts[0].chunks.length).toBeGreaterThan(1);
    puts.forEach(({ init, url }, i) => {
      expect(url.searchParams.get('partNumber')).toBe(String(i + 1));
      expect(init).toMatchObject({ method: 'PUT', credentials: 'omit', redirect: 'manual', duplex: 'half' });
      expect(init.headers).toEqual({ 'Content-Length': String(i === 2 ? 13 : partSize) });
    });
  });

  it('skips verified parts and replays neither start nor completion on a completed resume', async () => {
    await uploadHostedFile(client, path, { resume });
    expect(calls.map(call => call.name)).toEqual([
      'get_multipart_upload', 'sign_multipart_upload_parts', 'sign_multipart_upload_parts', 'complete_multipart_upload',
    ]);
    expect(puts.map(put => put.chunks[0][0])).toEqual([1, 3]);
    status = { ...completed, upload_id: 5, upload_guid: 'abc', contribution_id: null, submission: 'requirements_pending' };
    calls = [];
    await expect(uploadHostedFile(client, path, { resume })).resolves.toEqual({
      ...resultIds, uploadId: 5, uploadGuid: 'abc', contributionId: null, submission: 'requirements_pending',
    });
    expect(calls).toEqual([{ name: 'get_multipart_upload', args: { transfer_id: transferId } }]);
    expect(puts).toHaveLength(2);
  });

  it('rejects changed files and closed transfers without signing or sending bytes', async () => {
    await expect(uploadHostedFile(client, path, { resume: { ...resume, mtimeMs: 1 } })).rejects.toThrow(/changed/);
    status = completed;
    await expect(uploadHostedFile(client, path, { resume: { ...resume, mtimeMs: 1 } })).rejects.toThrow(/changed/);
    status = { state: 'aborted', transfer_id: transferId };
    await expect(uploadHostedFile(client, path, { resume })).rejects.toThrow(/no longer open/);
    expect(calls.map(call => call.name)).toEqual(['get_multipart_upload', 'get_multipart_upload', 'get_multipart_upload']);
    expect(puts).toHaveLength(0);
  });

  it('resumes a sparse multi-GiB file at the exact offset beyond 32 bits', async () => {
    const offset = 5 * 1024 ** 3;
    const tail = Buffer.from('last bytes');
    const file = await open(path, 'w');
    try {
      await file.write(tail, 0, tail.length, offset);
    } finally {
      await file.close();
    }
    resume.mtimeMs = (await stat(path)).mtimeMs;
    status = { ...status, part_size: offset, part_count: 2, uploaded_parts: [1], file_size: offset + tail.length };
    await uploadHostedFile(client, path, { resume });
    expect(puts).toHaveLength(1);
    expect(puts[0].chunks).toEqual([tail]);
    expect(calls[1].args).toEqual({ transfer_id: transferId, first_part: 2, count: 1 });
  });

  it('requests at most 25 signatures at a time', async () => {
    status = { ...status, part_size: 24 * 1024, part_count: 26, uploaded_parts: [] };
    await uploadHostedFile(client, path, { resume });
    expect(calls.slice(1, -1).map(call => call.args)).toEqual([
      { transfer_id: transferId, first_part: 1, count: 25 },
      { transfer_id: transferId, first_part: 26, count: 1 },
    ]);
    expect(Buffer.concat(puts.flatMap(put => put.chunks)).equals(bytes)).toBe(true);
  });

  it('rereads the same range on a transient failure and refreshes expired signatures once', async () => {
    replies = [503, 403, 200];
    await uploadHostedFile(client, path);
    expect(puts.map(put => put.chunks[0][0])).toEqual([1, 1, 1, 2, 3]);
    expect(puts[0].url.href).toBe(puts[1].url.href);
    expect(puts[2].url.href).not.toBe(puts[1].url.href);
    expect(calls[2].args).toEqual({ transfer_id: transferId, first_part: 1, count: 1 });
  });

  it('bounds network retries and keeps the transfer resumable without disclosing errors', async () => {
    replies = Array(3).fill(new Error(signed));
    await expect(uploadHostedFile(client, path)).rejects.toThrow('Upload part 1 failed (network or file read error).');
    expect(puts).toHaveLength(3);
    expect(calls.map(call => call.name)).toEqual(['start_multipart_upload', 'sign_multipart_upload_parts']);
  });

  it('does not follow redirects, retry permanent responses, or surface response bodies', async () => {
    replies = [307];
    await expect(uploadHostedFile(client, path)).rejects.toThrow(/^Upload part 1 failed \(HTTP 307\)\.$/);
    expect(puts).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it.each([
    { offset: 1 }, { length: partSize + 1 }, { part_number: 2 },
    { url: signed.replace('https:', 'http:') + '&partNumber=1' },
    { url: signed.replace('files.s3.', 'user:pass@files.s3.') + '&partNumber=1' },
    { url: signed.replace('amazonaws.com', 'amazonaws.com.example.org') + '&partNumber=1' },
    { url: signed + '&partNumber=2' },
  ])('rejects invalid signed part metadata before reading any range %#', async override => {
    overridePart = override;
    await expect(uploadHostedFile(client, path)).rejects.toThrow(/^(Invalid signed S3 upload URL|Signed part does not match the requested file range)\.$/);
    expect(puts).toHaveLength(0);
  });

  it('does not leak MCP tool payloads or transport errors', async () => {
    vi.spyOn(client, 'callTool')
      .mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: signed }] })
      .mockRejectedValueOnce(new Error(signed));
    for (let i = 0; i < 2; i++) {
      await expect(uploadHostedFile(client, path)).rejects.toThrow(/^start_multipart_upload failed\. Check the transfer status before retrying\.$/);
    }
    expect(puts).toHaveLength(0);
  });
});
