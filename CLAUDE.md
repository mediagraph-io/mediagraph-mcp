# CLAUDE.md

This file provides guidance to Claude Code when working with this repository.

## Project Overview

The Mediagraph CLI discovers organization tools from the hosted MCP service.
It also provides a stdio bridge, local file transfers and sync utilities.
The original standalone server and REST client remain for compatibility.

**Tech Stack:**
- TypeScript with ESM modules
- Node.js 20+
- MCP SDK (`@modelcontextprotocol/sdk`)
- OAuth 2.0 with PKCE for authentication
- Vitest for testing
- tsup for bundling

## Common Commands

```bash
# Install dependencies
npm install

# Build the project
npm run build

# Run in development mode (watch)
npm run dev

# Run tests
npm test

# Run tests in watch mode
npm run test:watch

# Type check without emitting
npm run typecheck

# Start the MCP server
npm start
```

## Project Structure

```
src/
├── index.ts              # CLI and stdio entry point
├── core/hosted.ts        # hosted SDK transport and discovery
├── cli/hosted.ts         # shell flags, local file adapters and hosted calls
├── hosted-server.ts      # stdio bridge without local file tools
├── api/
│   ├── client.ts         # Mediagraph API client (all HTTP methods)
│   ├── types.ts          # Re-exports from types/
│   └── types/            # Split type definitions by domain
│       ├── index.ts      # Re-exports all types
│       ├── assets.ts     # Asset, SearchParams, etc.
│       ├── groups.ts     # Collection, Lightbox, StorageFolder
│       ├── tags.ts       # Tag, Taxonomy, etc.
│       ├── users.ts      # User, Organization, Membership
│       └── ...           # Other domain types
├── auth/
│   ├── oauth.ts          # OAuth flow with PKCE support
│   └── token-store.ts    # Encrypted token storage
├── tools/                # Legacy standalone definitions and handlers
│   ├── index.ts          # Combines all tool modules
│   ├── shared.ts         # Common types and helpers
│   ├── assets.ts         # Asset tools (search, get, update, etc.)
│   ├── groups.ts         # Collection, Lightbox, StorageFolder tools
│   ├── tags.ts           # Tag, Taxonomy tools
│   ├── admin.ts          # User groups, invites, uploads, etc.
│   └── ...               # Other tool modules
├── resources/            # MCP resource providers
│   └── index.ts          # mediagraph:// URI handlers
└── __tests__/            # Test files
    ├── tools.test.ts
    ├── types.test.ts
    └── client.test.ts
```

## Architecture Patterns

### Hosted organization tools

Mediagraph Rails owns the catalog, scopes and execution. Add organization
operations in that checkout under `config/mcp/tools.yml` and `app/services/mcp`.
See the Rails guide at `docs/hosted-mcp.md`. Verify allowed and denied calls
there. Commands become available through `tools/list` without a CLI release.

Keep schema handling generic in `src/cli`. Only add a local adapter for a
feature that needs client-side work, such as streaming local file ranges.
The hosted path must honor the active grant, including narrowed schemas.
Do not fall back to REST on a hosted error. Keep legacy login, PAT and
standalone desktop behavior isolated from the hosted login.

## Testing

- Tests use Vitest with mocked fetch
- Mock responses need proper `headers.get()` function for Content-Type
- Client tests must handle retry logic (mock all retry attempts)

```typescript
// Helper for mocking responses
function createMockResponse(data: unknown, options = {}) {
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    headers: { get: (name) => name === 'Content-Type' ? 'application/json' : null },
    json: () => Promise.resolve(data),
  };
}
```

## Mediagraph API Reference

- **OpenAPI Spec**: `doc/open_api.json` - Use this as the authoritative reference for all API endpoints, parameters, and response schemas
- **Update spec**: Run `./scripts/update-openapi.sh` to copy latest from mediagraph-master repo
- **Online docs**: https://docs.mediagraph.io
- The API uses OAuth 2.0 with PKCE for public clients
- Organization context is sent via `OrganizationId` header
- Search supports advanced query syntax (AND, OR, NOT, field:value, wildcards)

When adding or modifying API integrations, always consult `doc/open_api.json` for:
- Endpoint paths and HTTP methods
- Request parameters (query, path, body)
- Response schemas and status codes
- Available enum values

## Search Query Syntax

The `search_assets` tool accepts advanced search queries:

```
dog                      # Basic search
NOT dog                  # Exclude term
dog AND cat              # Both terms
dog OR cat               # Either term
tag_text:nature          # Field-specific search
filename.keyword:IMG.jpg # Exact filename match
tag_text:part*           # Wildcard (starts with)
tag_text:*ial            # Wildcard (ends with)
NOT tag_text:**          # Assets without tags
(dog OR cat) AND ext:jpg # Complex grouping
```

## MCP App Development

When developing the MCP App (visual gallery UI):

- **Dev build**: `npm run build:dev` - Unminified React with full error messages
- **Prod build**: `npm run build` - Minified for production
- **Testing changes**: Close and reopen the Claude Desktop chat thread (no need to restart the app)
- **Logs**: Check `~/Library/Logs/Claude/mcp-server-mediagraph.log`
- **Console**: In Claude Desktop: View → Toggle Developer Tools → Console tab

## Git Workflow

- Do not commit without being asked
- Run tests before committing: `npm test`
- Build must pass: `npm run build`
