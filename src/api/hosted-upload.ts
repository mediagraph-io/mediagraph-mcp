/** Agent-side uploads. Only file metadata and control messages cross MCP. */
import { open, type FileHandle } from 'node:fs/promises';
import { basename } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

type HostedClient = Pick<Client, 'callTool'>;
type Fields = Record<string, unknown>;

export interface HostedUploadCheckpoint {
  transferId: string;
  mtimeMs: number;
}

export interface HostedUploadOptions {
  contentType?: string;
  uploadGuid?: string;
  contributionId?: number;
  assetId?: number | string;
  /** Persist this before the first PUT so an interrupted upload can resume. */
  onTransfer?: (checkpoint: HostedUploadCheckpoint) => void | Promise<void>;
  /** Only resume with the original, unchanged file. */
  resume?: HostedUploadCheckpoint;
}

export interface HostedUploadResult {
  transferId: string;
  asset: { id: number; guid: string };
  versionId: number;
  dataVersionNumber: number;
  uploadId?: number;
  uploadGuid?: string;
  contributionId?: number | null;
  submission?: 'open' | 'requested' | 'automatic' | 'requirements_pending';
}

const isObject = (value: unknown): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

// Never propagate tool/transport errors, which could echo a signed URL or credentials.
async function call(client: HostedClient, name: string, args: Fields): Promise<Fields> {
  const result = await client.callTool({ name, arguments: args }).catch(() => null);
  if (!result || result.isError || !isObject(result.structuredContent)) {
    throw new Error(name + ' failed. Check the transfer status before retrying.');
  }
  return result.structuredContent;
}

function completed(data: Fields, transferId: string): HostedUploadResult {
  const { asset, version_id: versionId, data_version_number: dataVersionNumber, submission } = data;
  if (data.state !== 'completed' || data.transfer_id !== transferId ||
      !positiveInteger(versionId) || !positiveInteger(dataVersionNumber) ||
      !isObject(asset) || !positiveInteger(asset.id) || typeof asset.guid !== 'string' || !asset.guid) {
    throw new Error('Invalid multipart completion result. Check the transfer status before retrying.');
  }
  const result = { transferId, asset: { id: asset.id, guid: asset.guid }, versionId, dataVersionNumber };
  if (submission === undefined) return result;
  const { upload_id: uploadId, upload_guid: uploadGuid, contribution_id: contributionId } = data;
  if (!positiveInteger(uploadId) || typeof uploadGuid !== 'string' ||
      (contributionId != null && !positiveInteger(contributionId)) ||
      (submission !== 'open' && submission !== 'requested' && submission !== 'automatic' && submission !== 'requirements_pending')) {
    throw new Error('Invalid upload submission result. Check the transfer status before retrying.');
  }
  return { ...result, uploadId, uploadGuid, contributionId, submission };
}

// Virtual-hosted and path-style S3 endpoints, including acceleration and dualstack.
const s3Host = /^(?:[a-z0-9.-]+\.)?s3(?:-accelerate)?(?:\.dualstack)?(?:[.-][a-z0-9-]+-\d+)?\.amazonaws\.com$/;

function signedPartUrl(value: unknown, partNumber: number): URL {
  if (typeof value === 'string' && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
        s3Host.test(url.hostname) && url.searchParams.get('partNumber') === String(partNumber) &&
        url.searchParams.get('uploadId') && url.searchParams.get('X-Amz-Signature')) return url;
  }
  throw new Error('Invalid signed S3 upload URL.');
}

// A single part can be several GiB. Read only a small chunk at a time, even on retry.
async function* readRange(file: FileHandle, offset: number, length: number) {
  while (length > 0) {
    const chunk = Buffer.allocUnsafe(Math.min(length, 256 * 1024));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) throw new Error('File ended during upload.');
    yield chunk.subarray(0, bytesRead);
    offset += bytesRead;
    length -= bytesRead;
  }
}

interface Part {
  number: number;
  offset: number;
  length: number;
  url: URL;
}

async function putPart(file: FileHandle, part: Part, refresh: () => Promise<Part[]>) {
  let url = part.url;
  let refreshed = false;
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'Content-Length': String(part.length) },
      body: readRange(file, part.offset, part.length),
      duplex: 'half',
      credentials: 'omit',
      redirect: 'manual',
    }).catch(() => null);
    await response?.body?.cancel().catch(() => {});
    if (response?.ok) return;
    const status = response?.status;
    if (attempt < 3 && status === 403 && !refreshed) {
      // A URL signed earlier in this batch may have expired.
      url = (await refresh())[0].url;
      refreshed = true;
    } else if (attempt < 3 && (!status || status === 408 || status === 429 || status >= 500)) {
      await delay(250 * attempt);
    } else {
      const reason = status ? 'HTTP ' + status : 'network or file read error';
      throw new Error('Upload part ' + part.number + ' failed (' + reason + ').');
    }
  }
}

/** Use a connected, authorized SDK Client for the full hosted Mediagraph MCP server. */
export async function uploadHostedFile(client: HostedClient, path: string, options: HostedUploadOptions = {}) {
  const { resume, contentType, uploadGuid, contributionId, assetId } = options;
  const targets = [uploadGuid, contributionId, assetId].filter(v => v !== undefined);
  if (resume && (contentType !== undefined || targets.length)) {
    throw new Error('A resumed transfer already has its destination and content type.');
  }
  if (targets.length > 1) throw new Error('Choose only one upload destination.');
  const filename = basename(path).replaceAll('\u202f', ' ');
  const file = await open(path, 'r');
  try {
    const before = await file.stat();
    const { size, mtimeMs } = before;
    if (!before.isFile() || !positiveInteger(size)) throw new Error('Expected a nonempty regular file.');
    const data = resume
      ? await call(client, 'get_multipart_upload', { transfer_id: resume.transferId })
      : await call(client, 'start_multipart_upload', {
        filename, file_size: size,
        ...(contentType !== undefined && { content_type: contentType }),
        ...(uploadGuid !== undefined && { upload_guid: uploadGuid }),
        ...(contributionId !== undefined && { contribution_id: contributionId }),
        ...(assetId !== undefined && { asset_id: assetId }),
      });
    if (resume && data.state === 'aborted') throw new Error('Transfer is no longer open for uploads.');
    const { transfer_id: transferId, part_size: partSize, part_count: partCount } = data;
    if (typeof transferId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(transferId) ||
        (resume && transferId !== resume.transferId) || !positiveInteger(partSize) ||
        !positiveInteger(partCount) || partCount > 10_000 || partCount !== Math.ceil(size / partSize) ||
        data.filename !== filename || data.file_size !== size) {
      throw new Error('Multipart transfer does not match this file.');
    }
    if (resume) {
      if (resume.mtimeMs !== mtimeMs) throw new Error('File changed since the transfer started.');
      if (data.state === 'completed') return completed(data, transferId);
      if (data.state !== 'uploading') throw new Error('Transfer is no longer open for uploads.');
    } else {
      await options.onTransfer?.({ transferId, mtimeMs });
    }

    const uploaded = resume ? data.uploaded_parts : [];
    if (!Array.isArray(uploaded) || !uploaded.every(n => positiveInteger(n) && n <= partCount)) {
      throw new Error('Invalid uploaded part list.');
    }
    const done = new Set(uploaded);
    const sign = async (first: number, count: number): Promise<Part[]> => {
      const { parts } = await call(client, 'sign_multipart_upload_parts', {
        transfer_id: transferId, first_part: first, count,
      });
      if (!Array.isArray(parts) || parts.length !== count) throw new Error('Invalid signed part list.');
      return parts.map((part, i) => {
        const number = first + i;
        const offset = (number - 1) * partSize;
        const length = Math.min(partSize, size - offset);
        if (!isObject(part) || part.part_number !== number || part.offset !== offset || part.length !== length) {
          throw new Error('Signed part does not match the requested file range.');
        }
        return { number, offset, length, url: signedPartUrl(part.url, number) };
      });
    };

    // Keep signatures fresh on large transfers. Only request contiguous missing parts.
    const batch = Math.max(1, Math.min(25, Math.floor(512 * 1024 * 1024 / partSize)));
    for (let first = 1; first <= partCount;) {
      if (done.has(first)) {
        first++;
        continue;
      }
      let count = 1;
      while (count < batch && first + count <= partCount && !done.has(first + count)) count++;
      for (const part of await sign(first, count)) {
        await putPart(file, part, () => sign(part.number, 1));
      }
      first += count;
    }

    const after = await file.stat();
    if (after.size !== size || after.mtimeMs !== mtimeMs) throw new Error('File changed during upload.');
    return completed(await call(client, 'complete_multipart_upload', { transfer_id: transferId }), transferId);
  } finally {
    await file.close();
  }
}
