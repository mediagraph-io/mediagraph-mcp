import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediagraphClient } from '../api/client.js';
import { galleryPageRequest } from '../app/gallerySearch.js';
import { TokenStore } from '../auth/token-store.js';
import { runCli } from '../cli/index.js';
import { handleTool } from '../tools/index.js';

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const client = new MediagraphClient({ requestSource: 'mcp', getAccessToken: async () => 'test-token' });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset());
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('extracted text', () => {
  it.each([
    ['get_asset_content', 'content', '  First page\r\nCafé\n' + 'Last page.'.repeat(2000)],
    ['get_asset_ocr_content', 'ocr_content', '文字\n42'],
    ['get_asset_content', 'content', ''],
    ['get_asset_ocr_content', 'ocr_content', ''],
  ])('preserves %s text including whitespace and empty bodies', async (tool, path, text) => {
    fetchMock.mockResolvedValueOnce(new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
    const result = await handleTool(tool, { id: 42 }, { client });
    expect(result.content).toEqual([{ type: 'text', text }]);
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(`/api/assets/42/${path}$`), expect.objectContaining({ method: 'GET' }));
  });

  it('keeps JSON parsing, non-text fallbacks and HTTP errors intact', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ content: 'legacy' }))
      .mockResolvedValueOnce(new Response('ignored', { headers: { 'Content-Type': 'text/html' } }))
      .mockResolvedValueOnce(new Response('ignored', { headers: { 'Content-Type': 'text/plain' } }))
      .mockResolvedValueOnce(new Response('denied', { status: 403 }));
    expect(await client.getAssetContent(42)).toEqual({ content: 'legacy' });
    expect(await client.getAssetOcrContent(42)).toEqual({});
    expect(await client.getAssetMeta(42)).toEqual({});
    await expect(handleTool('get_asset_content', { id: 42 }, { client })).rejects.toMatchObject({ statusCode: 403 });
  });

  it('prints a JSON-looking document as a string in the CLI', async () => {
    vi.stubEnv('MEDIAGRAPH_NO_UPDATE_CHECK', '1');
    vi.stubEnv('MEDIAGRAPH_PAT', 'test-pat');
    vi.stubEnv('MEDIAGRAPH_ORGANIZATION_ID', '7');
    vi.spyOn(TokenStore.prototype, 'load').mockReturnValue(null);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const text = ' {"page":1}\n';
    fetchMock.mockResolvedValueOnce(new Response(text));
    await runCli(['get_asset_content', '--id', '42']);
    expect(stdout).toHaveBeenCalledWith(JSON.stringify(text) + '\n');
  });
});

describe('asset search pagination', () => {
  it('uses total_entries across pages, honors the Rails page cap and retains requested aggregates', async () => {
    const aggs = { rating: { buckets: [] } };
    fetchMock.mockResolvedValueOnce(Response.json({ assets: [{ id: 42 }], total_entries: 201, total: 1, aggs }));
    const result = await handleTool('search_assets', { page: 3, per_page: 500, include_totals: true }, { client });
    expect(JSON.parse(result.content[0].text)).toEqual({
      assets: [{ id: 42 }], total: 201, page: 3, per_page: 100, total_pages: 3, aggs,
    });
    const params = new URL(fetchMock.mock.calls[0][0]).searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ page: '3', per_page: '100', include_totals: 'true' });
  });

  it.each([
    [{ total_entries: 0, total: 12 }, 0],
    [{ total: 0 }, 0],
    [{ total: 51 }, 51],
    [{}, 1],
  ])('handles zero and fallback totals for %j', async (counts, total) => {
    fetchMock.mockResolvedValueOnce(Response.json({ assets: [{ id: 42 }], ...counts }));
    const result = await handleTool('search_assets', { include_totals: false }, { client });
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      total, page: 1, per_page: 25, total_pages: Math.ceil(total / 25),
    });
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.has('include_totals')).toBe(false);
  });

  it('keeps the visual search filters, page size and organization when opening the next gallery page', async () => {
    const context = { client, organizationSlug: 'museum' };
    const input = { arguments: { q: 'birds', tags: ['fall', 'lake'], collection_id: 9, page: 1 } };
    fetchMock.mockResolvedValueOnce(Response.json({ assets: [{ id: 1 }], total_entries: 25 }))
      .mockResolvedValueOnce(Response.json({ assets: [{ id: 25 }], total_entries: 25 }));
    const first = await handleTool('search_assets_visual', input.arguments, context);
    const data = JSON.parse(first.content[0].text);
    expect(data).toMatchObject({ page: 1, total_pages: 2, per_page: 24 });

    const next = galleryPageRequest(input, data.page + 1, data.per_page)!;
    const second = await handleTool(next.name, next.arguments, context);
    expect(JSON.parse(second.content[0].text)).toMatchObject({
      assets: [{ id: 25 }], total: 25, page: 2, per_page: 24, total_pages: 2, organization_slug: 'museum',
    });
    const params = new URL(fetchMock.mock.calls[1][0]).searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ page: '2', q: 'birds', collection_id: '9', per_page: '24' });
    expect(params.getAll('tags[]')).toEqual(['fall', 'lake']);
    expect(params.has('include_totals')).toBe(false);
  });

  it('does not broaden a gallery search when the host omits tool arguments', () => {
    expect(galleryPageRequest(undefined, 2, 24)).toBeNull();
    expect(galleryPageRequest({}, 2, 24)).toBeNull();
    expect(galleryPageRequest({ arguments: {} }, 2, 24)).toEqual({
      name: 'search_assets_visual', arguments: { page: 2, per_page: 24 },
    });
  });
});

describe('transcript uploads', () => {
  const vtt = '\uFEFFWEBVTT\n\n00:00.000 --> 00:01.000\nCafé\n';
  const srt = '1\r\n00:00:00,000 --> 00:00:01,000\r\nCafé\r\n';
  const patClient = new MediagraphClient({
    requestSource: 'cli', getAuth: async () => ({ mode: 'basic', pat: 'test-pat', organizationId: 7 }),
  });

  it.each([
    { transcript: vtt, ext: 'vtt', type: 'text/vtt', auth: 'Bearer test-token', org: null, source: 'mcp', client },
    { transcript: srt, ext: 'srt', type: 'application/x-subrip', auth: 'Basic ' + Buffer.from(':test-pat').toString('base64'), org: '7', source: 'cli', client: patClient },
  ])('sends a multipart $ext file with intact bytes and $source authentication', async ({ transcript, ext, type, auth, org, source, client }) => {
    fetchMock.mockResolvedValueOnce(new Response(null, { headers: { 'Content-Type': 'application/json' } }));
    const result = await handleTool('upload_asset_transcript', { id: 42, transcript }, { client });
    expect(result.content[0].text).toBe('{}');
    const request = new Request(...fetchMock.mock.calls[0]);
    expect(new URL(request.url).pathname).toBe('/api/assets/42/upload_transcript');
    expect(request.method).toBe('PUT');
    expect(request.headers.get('Content-Type')).toMatch(/^multipart\/form-data; boundary=.+/);
    expect(request.headers.get('Authorization')).toBe(auth);
    expect(request.headers.get('OrganizationId')).toBe(org);
    expect(request.headers.get('X-Mediagraph-Source')).toBe(source);
    const form = await request.formData();
    expect([...form.keys()]).toEqual(['transcript']);
    const file = form.get('transcript') as File;
    expect(file.name).toBe(`transcript.${ext}`);
    expect(file.type).toBe(type);
    expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(transcript));
  });

  it('describes the multipart file on dry runs without authentication or sending data', async () => {
    const getAuth = vi.fn();
    const client = new MediagraphClient({ dryRun: true, getAuth });
    await expect(handleTool('upload_asset_transcript', { id: 42, transcript: vtt }, { client })).rejects.toMatchObject({
      name: 'DryRunIntercept',
      call: {
        method: 'PUT', path: '/api/assets/42/upload_transcript',
        body: { transcript: { filename: 'transcript.vtt', content_type: 'text/vtt', size: Buffer.byteLength(vtt) } },
      },
    });
    expect(getAuth).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects untimed plain text before upload', async () => {
    const result = await handleTool('upload_asset_transcript', { id: 42, transcript: 'plain text' }, { client });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/WebVTT.*SRT/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces Rails validation errors, even on HTTP 200', async () => {
    const errors = { transcript: ['Transcript has no cues'] };
    fetchMock.mockResolvedValueOnce(Response.json({ errors }, { status: 422 })).mockResolvedValueOnce(Response.json({ errors }));
    const upload = () => handleTool('upload_asset_transcript', { id: 42, transcript: 'WEBVTT' }, { client });
    await expect(upload()).rejects.toMatchObject({ statusCode: 422, errorBody: { errors }, message: errors.transcript[0] });
    expect(await upload()).toMatchObject({ isError: true, content: [{ text: errors.transcript[0] }] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not replay a version-changing upload after an ambiguous failure', async () => {
    fetchMock.mockRejectedValue(new Error('connection lost'));
    const result = await handleTool('upload_asset_transcript', { id: 42, transcript: vtt }, { client });
    expect(result.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
