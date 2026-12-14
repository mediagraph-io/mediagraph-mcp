import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema, ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { connectHosted, hostedError } from './core/hosted.js';

// For MCP hosts with stdio only. Forward protocol data, never CLI conveniences
// such as local file paths. The remote server owns the gallery and permissions.
export async function runHostedServer(): Promise<void> {
  const remote = await connectHosted();
  const resources = !!remote.getServerCapabilities()?.resources;
  const server = new Server(
    { name: 'mediagraph-stdio', version: '1.0.0' },
    { capabilities: { tools: {}, ...(resources && { resources: {} }) }, instructions: remote.getInstructions() },
  );
  server.onclose = () => { void remote.close(); };
  server.setRequestHandler(ListToolsRequestSchema, request => remote.listTools(request.params));
  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    try {
      const args = request.params.arguments ?? {};
      if (['file_path', 'file_paths', 'resume', 'checkpoint'].some(key => Object.hasOwn(args, key))) {
        return { isError: true, content: [{ type: 'text', text: 'Local file flags are only available in the CLI.' }] };
      }
      return await remote.callTool(request.params, undefined, { signal });
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: hostedError(error).message }] };
    }
  });
  if (resources) {
    server.setRequestHandler(ListResourcesRequestSchema, request => remote.listResources(request.params));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, request => remote.listResourceTemplates(request.params));
    server.setRequestHandler(ReadResourceRequestSchema, request => remote.readResource(request.params));
  }
  try {
    await server.connect(new StdioServerTransport());
  } catch (error) {
    await remote.close();
    throw error;
  }
}
