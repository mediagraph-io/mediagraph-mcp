# Mediagraph CLI

Connect a compatible AI app directly to `https://mediagraph.io/mcp` using
a registered OAuth connector. For shell scripts, local files or a stdio-only
client, this package connects to the same hosted service. The command names,
flags and permissions come from the connected organization's tool catalog.

## Start with hosted MCP

Use a build of `@mediagraph/cli` that supports hosted MCP and a deployment
with the connector enabled for your organization. See [Development](#development)
for running from this checkout before publication.

Use a confirmed Mediagraph account with an active membership. Anonymous
accounts and automatic client registration are unavailable. For interactive
login, run the CLI in a trusted environment where you can protect the
connector's credentials.

1. For the organization picker, have the deployment operator register a
   picker connector. For a fixed organization and permission, an organization
   admin can use **Integrations → OAuth Apps → Create MCP connector**.
2. Register the exact callback `http://127.0.0.1:52585/callback`. If you
   choose another port, register that exact URL and set
   `MEDIAGRAPH_MCP_REDIRECT_PORT` to the same port. A busy port stops login.
3. Supply `MEDIAGRAPH_MCP_CLIENT_ID` and `MEDIAGRAPH_MCP_CLIENT_SECRET`
   through your secret manager. Keep the same ID available to use the
   saved login and the secret available for refresh. Never distribute a
   shared secret with the CLI or put it in commands, prompts or client JSON.

With a picker connector, sign in and choose one eligible organization.
Review the proposed permissions before approving access.

```bash
npm install -g @mediagraph/cli
mediagraph auth login
mediagraph auth status
mediagraph list-tools --brief
mediagraph search_assets --q "campaign brief" --per_page 5
```

Use `auth login --read-only` to request all advertised read permissions or
`auth login --scope asset:read,tag:write` to narrow the choices. For a
restricted picker, request only permissions included in its registration,
such as `auth login --scope asset:read`. Sign in again to change the
selected organization or permissions.

For a **fixed connector**, use `mediagraph auth login --scope mcp:read` or
`mediagraph auth login --scope mcp:full` to match its registration. Only
a fixed read connector can omit its fixed scope. The member approves the
specified organization and permission. A read-only
connector provides asset search, details, source text and relationships.
Full access includes writes allowed by the member's role. Changing the
organization or permission requires a different registration. Use a separate
`MEDIAGRAPH_CONFIG_DIR` per profile to keep several logins to one endpoint.

`auth status` reports the local login. Use `whoami` when available to confirm
the remote organization. Each invocation reads all pages of `tools/list`.
Tool help, search, and previews require a valid connection. A newly deployed
organization tool appears on the next command when the grant permits it.
Hosted errors never trigger a second attempt with REST credentials.

## Existing installations and automation

| Situation | How to connect |
| --- | --- |
| Hosted automation | Supply a hosted MCP bearer in `MEDIAGRAPH_MCP_ACCESS_TOKEN` through your secret manager. The caller manages its lifetime. |
| Existing REST OAuth login | Select `MEDIAGRAPH_BACKEND=legacy`. Use `MEDIAGRAPH_BACKEND=legacy mediagraph auth login` for a new REST login. |
| Existing PAT scripts | Set `MEDIAGRAPH_PAT` and a numeric `MEDIAGRAPH_ORGANIZATION_ID` together. This selects REST. |
| Local `sync` and `watch` | Use separate REST credentials for the intended organization. Existing scheduled runs need a saved REST login or a PAT. |
| Existing desktop stdio configuration | With no backend settings, bare `mediagraph` and `mediagraph serve` still launch the standalone server. |

A REST endpoint, client or redirect-port override selects the legacy client.
If both hosted and REST settings are present, explicitly set
`MEDIAGRAPH_BACKEND=hosted` or `MEDIAGRAPH_BACKEND=legacy`. Check the
organization before running writes. A hosted login never replaces a REST login.

## CLI usage

```bash
mediagraph <tool> [flags]              # invoke any tool, prints JSON
mediagraph <tool> --help               # show flags for a tool
mediagraph list-tools [--brief]        # every tool, JSON
mediagraph search-tools "<query>"      # ranked keyword search over the registry
mediagraph skills [name|list|all]      # focused Markdown recipes for agents
mediagraph skill                       # full bundled agent onboarding guide
mediagraph sync ...                    # continuous folder sync (see below)
mediagraph serve --hosted              # bridge a stdio client to hosted MCP
mediagraph auth login | logout | status
```

### Tool flags

Every tool's flags are derived from its JSON Schema:

```bash
# Flag form
mediagraph search_assets --q "tag_text:nature" --per_page 5
mediagraph create_bulk_job --asset_ids 12,34,56 --tag_names sunset --tag_mode add

# Or pass the whole input as JSON
mediagraph search_assets --json '{"q":"tag_text:nature","per_page":5}'
```

Type coercion: numbers, booleans (`--flag` / `--no-flag`), arrays (comma-separated, repeated, or JSON), objects (JSON only).

### Global flags

Availability depends on the current tool and grant.

| Flag | Purpose |
| --- | --- |
| `--all` | Collect pages from a paginated read tool, up to 10,000 rows |
| `--limit N` | Cap total rows when paginating (default 10000) |
| `--dry-run` | Discover tools and preview the proposed call locally without invoking it |
| `--wait` | Poll a job when `list-tools` reports `wait: true` |
| `--wait-timeout SEC` | Cap `--wait` duration (default 600) |
| `--envelope` | Wrap stdout in `{ok, tool, data, meta:{duration_ms, ...}}` |
| `--brief` | Trim `list-tools` descriptions to one line |

Examples:

```bash
# Get all assets matching a query, capped at 500
mediagraph search_assets --q "tag_text:nature" --all --limit 500

# Preview a destructive op
mediagraph delete_asset --id 42 --dry-run

# Block until a bulk job finishes
mediagraph create_bulk_job --asset_ids 1,2,3 --tag_names sunset --tag_mode add --wait
```

## Output contract

- **stdout** — JSON only (always parseable). With `--envelope`, wrapped in `{ok, tool, data, meta}`.
- **stderr** — structured error envelope: `{ok: false, code, error, hint?, context?}`.
- **exit code** — `0` success, `1` runtime/tool/network, `2` argument parse error, `3` auth required.

Stable error codes: `AUTH_REQUIRED`, `BAD_ARGS`, `UNKNOWN_COMMAND`, `UNKNOWN_TOOL`, `NOT_FOUND`, `RUN_LOCKED`, `NETWORK`, `RATE_LIMITED`, `TOOL_ERROR`, `CONFIG_ERROR`, `INTERNAL`.

Hosted HTTP 429 errors include the server's `Retry-After` when present. If a
status check fails after submission, use `context.submitted` to find the job.
Check its state before retrying. A timeout does not cancel a job.

## Search syntax

The `q` parameter on `search_assets` accepts advanced operators:

| Form | Example | Meaning |
| --- | --- | --- |
| Term | `dog` | Match across all searchable fields (cross_fields) |
| Phrase | `"red barn"` | Both terms in same field, in order |
| Exclude | `NOT dog`, `-dog` | Exclude matches |
| Combine | `dog AND cat`, `dog OR cat` | Boolean ops |
| Field | `tag_text:nature`, `filename.keyword:IMG.jpg` | Field-scoped |
| Wildcard | `tag_text:part*`, `tag_text:?artial` | `*` any chars, `?` one char |
| Existence | `tag_text:**` / `NOT tag_text:**` | Has any value / has no value |
| Group | `(dog OR cat) AND ext:jpg` | Parenthesized |

Common fields: `tag_text`, `filename.keyword`, `description`, `title`, `ext`, `creator_text`, `copyright`, `city`, `state`, `country`.

## Continuous folder sync

Mirror a remote storage folder to a local directory (or vice versa) and keep them in sync on a schedule. Resilient to crashes and reboots: every run is idempotent, state persists at `~/.mediagraph/sync/<name>/state.json`, and in-flight ops are resumed on the next run.

Three modes: **download** (pull-only — auto-fetch new assets and new `data_version_number` bumps; metadata-only changes do NOT re-download), **upload** (push-only — hash + skip unchanged, mirror folder structure), **two-way** (conflicts land as `<file>.conflict-v<N>` next to the local file).

```bash
mediagraph sync init my-pull --mode download \
  --storage-folder-id 42 --local-path ~/Pictures/mediagraph \
  --frequency hourly
mediagraph sync run my-pull       # one-shot reconciliation; safe to repeat
mediagraph sync install my-pull   # registers a launchd job (macOS)
mediagraph sync status my-pull    # JSON summary of last run
```

Harness options (the `run` command is the same in all cases):
- **OS scheduler (recommended)**: `mediagraph sync install <name>` writes a launchd plist on macOS. Survives reboots, captures logs.
- **Coding-agent loop**: in Claude Code, `/loop 1h mediagraph sync run <name>`.
- **Long-running watcher**: `mediagraph sync watch <name>` for low latency without a cron.
- **Manual**: just run `mediagraph sync run <name>` whenever.

## Discovering tools

Search the catalog for this connection, or open a bundled recipe offline.

```bash
mediagraph skills                      # focused guide index
mediagraph skills search               # asset search and inspection recipes
mediagraph search-tools "rename file" --limit 5
mediagraph search-tools "watermark"
mediagraph create_bulk_job --help     # one tool, full schema
```

## Connect a stdio client

For clients that only launch a local command, complete the appropriate login
above first. Launch the bridge with the same endpoint, configuration directory
and connector environment, including the secret for automatic refresh.
Alternatively supply a short-lived hosted bearer through the environment.

```json
{
  "mcpServers": {
    "mediagraph": {
      "command": "mediagraph",
      "args": ["serve", "--hosted"]
    }
  }
}
```

The bridge relays the hosted catalog, calls and available gallery resources.
It provides no local filesystem tools. Restart the bridge after changing
logins. The standalone desktop server remains available for existing clients
and its local resources while we verify compatibility with individual hosts.

### Upload large files through hosted MCP

In the picker, grant `asset:write` and `upload:write`. Revisions also need
`asset_data_version:write`. Fixed connectors require `mcp:full`.
The CLI streams local files to signed storage URLs. The machine running the
command must be able to read the file and reach storage.

```bash
mediagraph upload_file --file_path ./video.mp4 --checkpoint ./video.transfer.json
# Only after interruption, with the same file, client and login
mediagraph upload_file --file_path ./video.mp4 --resume ./video.transfer.json
# Repeat the flag for multiple paths. Commas are part of the filename.
mediagraph upload_files --file_paths ./a.jpg --file_paths ./b.mov
mediagraph add_asset_version --id 123 --file_path ./revision.mov
```

Choose a new checkpoint filename. A batch with `--upload_guid` leaves the
caller's session open. On a partial failure, inspect `context.results` and
`context.failed_file` before resuming. Save `context.checkpoint` as private JSON
when present and use `upload_file --file_path … --resume …` for that file.
Finalize an open session once all files are present. A submission of
`automatic` means the storage folder or quick upload handles submission
during processing. Do not submit again. To check processing with the same
connection, run `mediagraph get_multipart_upload --transfer_id "$transfer_id"`
using the receipt's `transfer_id`. A completed transfer can still be processing.
Check `processing_state` for `processed`, `processing_error` or `uploading_error`.
Completed receipts require permission to view the asset. If that permission
is pending, ask a library manager to confirm processing before retrying.

### Use the Node.js upload helper

In a Node.js agent, install `@mediagraph/cli` locally and pass a connected, authorized MCP SDK `Client` for the full hosted server. The agent needs read access to the file and outbound HTTPS access to S3. Only metadata goes through MCP. The helper streams file ranges directly to signed S3 URLs.

```js
import { readFile, writeFile } from 'node:fs/promises';
import { uploadHostedFile } from '@mediagraph/cli/dist/api/hosted-upload.js';

const path = './video.mp4';
const checkpoint = './video.upload.json';
const { asset } = await uploadHostedFile(client, path, {
  contentType: 'video/mp4',
  onTransfer: data => writeFile(checkpoint, JSON.stringify(data), { mode: 0o600 }),
});
```

For an existing upload, contribution, or new asset version, pass one of `uploadGuid`, `contributionId`, or `assetId` when starting. The result includes version details and, for new assets, a `submission` status. Check for open uploads or pending requirements before assuming submission.

After interruption, resume with the same unchanged file. Name, size, and modification time checks cannot prove byte identity.

```js
const resume = JSON.parse(await readFile(checkpoint, 'utf8'));
await uploadHostedFile(client, path, { resume });
```

Resume skips stored parts and returns the existing asset if completion already succeeded. To abandon an open transfer, call `await client.callTool({ name: 'abort_multipart_upload', arguments: { transfer_id: resume.transferId } })` instead. Check the result before discarding the checkpoint. Keep signed URLs out of logs and prompts.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `MEDIAGRAPH_MCP_URL` | `https://mediagraph.io/mcp` | Hosted endpoint. HTTP is allowed only on loopback. |
| `MEDIAGRAPH_MCP_CLIENT_ID` | — | Registered picker or fixed connector ID |
| `MEDIAGRAPH_MCP_CLIENT_SECRET` | — | Required for hosted login and refresh |
| `MEDIAGRAPH_MCP_REDIRECT_PORT` | `52585` | Registered callback port on `127.0.0.1` for `/callback` |
| `MEDIAGRAPH_MCP_ACCESS_TOKEN` | — | Hosted bearer supplied by the caller |
| `MEDIAGRAPH_CONFIG_DIR` | `~/.mediagraph` | Hosted login files and update cache |
| `MEDIAGRAPH_BACKEND` | Automatic | Explicitly select `hosted` or `legacy` |
| `MEDIAGRAPH_PAT` | — | REST Personal Access Token |
| `MEDIAGRAPH_ORGANIZATION_ID` | — | Organization id (required with PAT) |
| `MEDIAGRAPH_API_URL` | `https://api.mediagraph.io` | API host |
| `MEDIAGRAPH_OAUTH_URL` | `https://mediagraph.io` | OAuth host |
| `MEDIAGRAPH_CLIENT_ID` | *(bundled)* | OAuth client id (custom apps) |
| `MEDIAGRAPH_CLIENT_SECRET` | — | OAuth client secret (confidential clients) |
| `MEDIAGRAPH_REDIRECT_PORT` | `52584` | Local OAuth callback port |
| `MEDIAGRAPH_SYNC_ROOT` | `~/.mediagraph/sync` | Override sync state directory |

## Agent guides

`mediagraph skills` prints focused Markdown guides for agents: search, organize, metadata, ingest, bulk jobs/imports, sharing, workflows, and admin. `mediagraph skill` prints the full bundled `SKILL.md` onboarding guide.

## Security

Hosted login uses OAuth with S256 PKCE and a temporary listener at the
registered loopback callback. The CLI sends the connector secret only to
the configured origin's token endpoint and never saves it with the login.
An encrypted token file and a separate owner-only key file live together
in the configuration directory, scoped to the endpoint. Protect that
directory and its backups. Interactive grants refresh automatically when
possible. `mediagraph auth logout` clears local credentials. Disconnect
the app in Mediagraph to revoke remote access.

## Development

Mediagraph Rails owns the hosted catalog in `config/mcp/tools.yml`, with
permission checks and handlers in `app/services/mcp`. For new organization
tools, change the server and its tests. Keep `src/tools` for compatibility.
Use the CLI for local file access, discovery, argument parsing and output.

```bash
git clone https://github.com/mediagraph-io/mediagraph-mcp.git
cd mediagraph-mcp
npm install
npm run build       # tsup bundle to dist/
npm test            # vitest
npm run typecheck
```

Run the local build:

```bash
node dist/index.js auth login
node dist/index.js auth status
node dist/index.js search_assets --q "test" --per_page 5
```

Test with the MCP inspector:

```bash
npx @modelcontextprotocol/inspector node dist/index.js serve
```

## License

MIT — see [LICENSE](LICENSE).

## Support

- [Mediagraph](https://www.mediagraph.io) — product info, pricing, demos
- [API Documentation](https://docs.mediagraph.io)
- [GitHub Issues](https://github.com/mediagraph/mediagraph-mcp/issues)

### History provenance

Hosted commands and the stdio bridge run as `mcp` in Mediagraph History.
Standalone MCP also uses `mcp`. Legacy HTTP CLI requests, including sync and
watch, use `cli`. Both labels appear as Agent.

Use `get_asset_event_log` with `request_source` set to `mcp`, `cli`, `web`,
`api`, `system`, `agent` (MCP and CLI), or `unknown` (historical or unattributed records).
Source labels describe provenance, not authorization or human approval.

### Dedicated super-admin folder duplication

This staff command requires `MEDIAGRAPH_BACKEND=legacy` and separate REST authorization.
Preview is the default. An active issuing membership, current super-admin role,
and explicit `bulk_job:write` or `bulk_jobs:write` token scope are required.

```sh
mediagraph duplicate_storage_folder_to_collection --source 123 --destination 456 --preview
mediagraph duplicate_storage_folder_to_collection --source 123 --destination 456 --execute --idempotency_key request_20261102_example --wait
mediagraph watch bulk_job <guid>
mediagraph cancel_bulk_job --id <guid>
```

The server reports resolved targets, live subtree counts, destination conflicts,
and dedicated worker readiness. It never deletes destination content. Production
needs one separately provisioned admin worker; this command does not provision or
scale it. Occupied capacity returns 409; absent/misconfigured workers return 503.
Reuse the same key after an uncertain response: retries return the existing job.
`--dry-run` only prints the HTTP request; `--preview` queries server readiness.
`--wait` requires execute and follows retries until processed, failed, or canceled.
Inspect the returned error and counts: processed can include a graceful failure.
Do not move/delete source content during a live-tree duplication.
