import type { McpUiToolInputNotification } from '@modelcontextprotocol/ext-apps';

export function galleryPageRequest(
  input: McpUiToolInputNotification['params'] | undefined,
  page: number,
  perPage: number,
) {
  // Missing host input is different from an explicitly unfiltered search ({}).
  if (!input?.arguments) return null;
  return {
    name: 'search_assets_visual',
    arguments: { ...input.arguments, page, per_page: perPage },
  };
}
