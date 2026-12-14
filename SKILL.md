---
name: mediagraph
description: |
  Use the `mediagraph` CLI to interact with Mediagraph (digital asset
  management). Covers asset search, tagging, collections, lightboxes,
  storage folders, rights packages, sharing, bulk jobs, uploads, custom
  meta, taxonomies, webhooks, and admin. Use when the user asks to find,
  organize, tag, share, export, or otherwise work with media assets in
  Mediagraph.
---

# Mediagraph CLI

When the AI host supports remote MCP, connect to `https://mediagraph.io/mcp`
using a registered OAuth connector. Discover the current tools with
`tools/list` and follow every `nextCursor`. Use the CLI for shell scripts,
local files or a stdio bridge.

## Install and connect

Use a hosted-capable release with a Mediagraph deployment that has MCP enabled.
Sign in with a confirmed account and an active membership. Anonymous accounts
cannot connect. The deployment operator registers a picker connector, or an
organization admin registers a fixed connector. The CLI's exact callback is
`http://127.0.0.1:52585/callback`. A custom `MEDIAGRAPH_MCP_REDIRECT_PORT`
must match the registered URL.

In a trusted environment, inject `MEDIAGRAPH_MCP_CLIENT_ID` and
`MEDIAGRAPH_MCP_CLIENT_SECRET` from a secret manager for login and refresh.
Keep the same ID set when using saved credentials. Never ask the user to paste
a connector secret into a prompt. For a picker connector, run the following
commands and approve one eligible organization in the browser.

```bash
npm install -g @mediagraph/cli
mediagraph auth login
mediagraph auth status
mediagraph list-tools --brief
mediagraph search-tools "source text"
```

Use `auth login --read-only` to request all advertised reads.
For a restricted picker, use an explicit subset of its registered permissions
such as `auth login --scope asset:read`.
For a fixed connector, use `auth login --scope mcp:read` or
`auth login --scope mcp:full` to match the registered permission. Verify
the organization with `whoami` when available. The fixed read connector
provides asset search, details, source text and relationships only.

Scope the login to a deployment with `MEDIAGRAPH_MCP_URL` and keep separate
profiles with `MEDIAGRAPH_CONFIG_DIR`. Protect this directory. It holds both
encrypted tokens and their local key. `auth logout` clears the local login.
For automation, inject `MEDIAGRAPH_MCP_ACCESS_TOKEN` through a secret manager.
Keep credentials and signed URLs out of prompts.

## Compatibility

`sync` and `watch` require separate REST credentials. For an existing REST
login use `MEDIAGRAPH_BACKEND=legacy`. For PAT scripts set `MEDIAGRAPH_PAT`
and `MEDIAGRAPH_ORGANIZATION_ID` together. A REST endpoint or OAuth client
override selects legacy mode. Use an explicit backend if both hosted and REST
settings are present. Never switch accounts or credentials to work around a
denied call.

## Invocation contract

```bash
mediagraph <command|tool_name> [flags]
```

Output:
- **stdout**: JSON of the result (always JSON for tool calls). With
  `--envelope`, wraps in `{ok, tool, data, meta}`.
- **stderr**: structured error envelope `{ok: false, code, error, hint?, context?}`
- **exit code**:
  - `0` success
  - `1` runtime / network / tool error
  - `2` argument parse error (`BAD_ARGS`)
  - `3` auth required (`AUTH_REQUIRED`)

Stable error codes (`code` field): `AUTH_REQUIRED`, `INSUFFICIENT_SCOPE`,
`BAD_ARGS`, `UNKNOWN_COMMAND`, `UNKNOWN_TOOL`, `NOT_FOUND`, `RUN_LOCKED`,
`NETWORK`, `RATE_LIMITED`, `TOOL_ERROR`, `CONFIG_ERROR`, `INTERNAL`.

If a command is unavailable, check `list-tools` and the grant. Stop on a
permission denial. If polling fails, `context.submitted` identifies the job
that already started. Check its status before considering another submission.

### Global flags

| Flag | Purpose |
| --- | --- |
| `--all` | Collect pages of a paginated read tool, up to 10,000 rows |
| `--limit N` | Cap total rows when paginating (default 10000) |
| `--dry-run` | Preview after discovery, without calling the hosted tool |
| `--wait` | Poll jobs marked `wait: true` in `list-tools` |
| `--wait-timeout SEC` | Cap `--wait` duration (default 600) |
| `--envelope` | Wrap stdout in `{ok, tool, data, meta:{duration_ms, ...}}` |
| `--brief` | Trim `list-tools` descriptions to one line |

Examples:
```bash
# Full search results, capped at 500 rows
mediagraph search_assets --q "tag_text:nature" --all --limit 500

# Preview a destructive operation without making it
mediagraph delete_asset --id 42 --dry-run

# Kick off a bulk job and block until it finishes
mediagraph create_bulk_job --asset_ids 1,2,3 --tag_names sunset --tag_mode add --wait
```

Top-level commands:

| Command | Purpose |
| --- | --- |
| `skills [name/list/all]` | Print focused agent recipe guides for search, organize, metadata, ingest, bulk jobs/imports, sharing, workflows, and admin |
| `skill [name]` | Print this full agent guide, or one focused guide when a name is provided |
| `serve --hosted` | Bridge stdio to hosted MCP. Bare `serve` retains the desktop server by default. |
| `auth login [--read-only \| --scope <CSV>]` / `auth logout` / `auth status` | Hosted OAuth. Use entity permissions for the picker or one fixed scope, `mcp:read` or `mcp:full`. |
| `update` | Force a fresh npm-registry check; emits `{current, latest, updateAvailable, installCommand}` JSON |
| `list-tools` | Print every tool name, description, required + optional flags |
| `search-tools <query>` | Ranked keyword search over the tool registry |
| `sync ...` | Continuous folder sync (see below) |
| `watch <type> <id>` | Stream progress for a long-running job. Tries an ActionCable WebSocket subscription first (low-latency push), falls back to polling on any failure. Each event prints as a JSON line. Types: `bulk_job <guid>`, `upload <id>`, `asset <id>` (single-asset processing pipeline), `meta_import <id>`, `tag_import <id>`, `ingestion <id>`, `share <id>`, `bulk_upload <guid>`, `meta_download <id>`. Flags: `--timeout SEC`, `--poll-only`, `--ws-only`, `--poll-interval SEC`. |
| `<tool_name> --help` | Show flags for a single tool |
| `<tool_name> [flags]` | Invoke a tool, prints JSON |

Anything that isn't a built-in command is treated as a tool name.

## Passing arguments

Every tool's flags come from its JSON Schema. Two equivalent forms:

**Flag form** — derived from the schema:
```bash
mediagraph search_assets --q "tag_text:nature" --per_page 5
mediagraph create_bulk_job --asset_ids 12,34,56 --tag_names sunset,beach --tag_mode add
```

**JSON form** — pass the whole input as one blob:
```bash
mediagraph search_assets --json '{"q":"tag_text:nature","per_page":5}'
```

Type coercion:
- numbers/booleans/strings: as written (`--per_page 25`, `--enabled true`)
- booleans: `--flag` ⇒ true, `--no-flag` ⇒ false, or explicit `--flag true`
- arrays: comma-separated (`--asset_ids 1,2,3`), repeated (`--ids 1 --ids 2`), or JSON (`--ids '[1,2,3]'`)
- Hosted `--file_paths` accepts one literal path per flag. Repeat the flag for more files.
- objects: JSON only (`--filter '{"k":"v"}'`)

If you don't know a tool's schema, run:
```bash
mediagraph list-tools                      # everything, JSON
mediagraph search-tools "rename file"     # ranked matches by keyword (cheap)
mediagraph <tool_name> --help              # one tool, human-readable
```

Prefer `search-tools` over `list-tools` when context budget matters — it
returns a ranked top-N with name, required flags, properties, and a snippet
from the description.

## Search syntax (`search_assets --q ...`)

The `q` parameter supports advanced operators:

| Form | Example | Meaning |
| --- | --- | --- |
| Term | `dog` | Match across all searchable fields (cross_fields) |
| Phrase | `"red barn"` | Both terms in same field, in order |
| Exclude | `NOT dog` or `-dog` | Exclude matches |
| Combine | `dog AND cat`, `dog OR cat` | Boolean ops |
| Field | `tag_text:nature`, `filename.keyword:IMG.jpg` | Field-scoped |
| Wildcard | `tag_text:part*`, `tag_text:?artial` | `*` any chars, `?` one char |
| Existence | `tag_text:**` / `NOT tag_text:**` | Has any value / has no value |
| Group | `(dog OR cat) AND ext:jpg` | Parenthesized |

Common fields: `tag_text`, `filename.keyword`, `description`, `title`, `ext`,
`creator_text`, `copyright`, `city`, `state`, `country`.

## Discover capabilities

Use `mediagraph search-tools "<task>"` and `mediagraph <tool> --help` to
see the current options. The catalog is specific to the connected organization
and grant. Use `mediagraph skills list` for offline workflow examples.

- For an answer with sources, search for candidate assets, inspect a result by
  GUID, and use `read_asset_text` to read available document, transcript or
  OCR text. Continue with `next_offset`. Restart if `source_revision` changes.
- Use `get_related_assets` for permitted supporting material. Cite the source
  asset and the relevant excerpt or timecode. Report missing evidence.
- Use `generate_url` for links when available. Check sharing and rights
  before distributing a file or link.
- For changes, verify the target IDs and use `--dry-run` to inspect the request.
  The server checks actual permissions and data only on execution.

## Watching long-running jobs

With hosted MCP, use `--wait` where available. The following `watch` examples
require a separate REST login in the intended organization.

For anything that runs asynchronously on the server (bulk jobs, asset
processing, imports, share generation, …) prefer `mediagraph watch` over
polling. It opens an ActionCable WebSocket subscription, prints each
progress event as a JSON line on stdout, and exits 0 when the job hits a
terminal state. Falls back to polling if the WS path fails — you don't
have to choose.

```bash
mediagraph watch <type> <id> [--timeout SEC] [--poll-only|--ws-only] [--poll-interval SEC]
```

| Type | What it watches | What `<id>` is |
| --- | --- | --- |
| `bulk_job` | tagging / rights / rename / etc. bulk operations | `guid` from `create_bulk_job` |
| `upload` | a multi-asset upload session | upload `id` |
| `asset` | a single asset's processing pipeline (transcode, thumbs, AI tagging, face indexing) | asset `id` |
| `meta_import` / `tag_import` | CSV-driven metadata or tag imports | import `id` |
| `ingestion` | FTP / Frame.io style ingest | ingestion `id` |
| `share` | share generation pipeline (zip prep + URL signing) | share `id` |
| `bulk_upload` | large bulk-upload sessions | session `guid` |
| `meta_download` | background CSV export of asset metadata | download `id` |

Pipe directly into `jq` to react to events as they arrive, or `tee` to
keep the full stream while computing on it.

`watch` vs `--wait`:
- `watch` streams every progress event in real-time and exits at terminal.
  Use this when you want to surface progress, log per-step state, or react
  before completion.
- `--wait` is a global flag that polls the sibling `get_*` endpoint until
  terminal and returns only the final state. Use this when you don't care
  about the journey, just the destination.

## Common workflows

**Find all untagged JPEGs:**
```bash
mediagraph search_assets --q 'NOT tag_text:** AND ext:jpg' --per_page 100
```

**Bulk-tag a set of assets and watch progress:**
```bash
guid=$(mediagraph create_bulk_job --asset_ids 12,34,56 --tag_names sunset,beach --tag_mode add | jq -r .guid)
mediagraph watch bulk_job "$guid"      # streams progress=0/20/40/.../100, exits at done
```

**Upload an image and check processing through the same connector**
```bash
transfer_id=$(mediagraph upload_file --file_path /path/to/photo.jpg | jq -er .transfer_id)
mediagraph get_multipart_upload --transfer_id "$transfer_id" | jq .processing_state
```

Check for `processed`, `processing_error` or `uploading_error`. If processing is still in progress, check again after a delay.

**Watch video processing events with separate REST credentials**
```bash
id=$(mediagraph upload_file --file_path clip.mp4 | jq -r .asset.id)
MEDIAGRAPH_BACKEND=legacy mediagraph watch asset "$id" --timeout 600
# emits intermediate processingProgress events (storage move, thumb, transcode,
# face index) and exits when attrs.final_storage=true or aasm_state=processed
```

**Preview a rename before submitting:**
```bash
mediagraph preview_rename_bulk_job --rename_preset_id 4 --asset_ids 1,2,3 --custom_text "trip"
```

**Export metadata to CSV (background):**
```bash
mediagraph create_meta_download --asset_ids "1,2,3,4" --column_preset basic --send_email true
mediagraph list_meta_downloads --per_page 5    # poll for the new row
```

**Share a collection and poll its status:**
```bash
mediagraph create_share_link --asset_group_id 42 --image_and_video_permission download_large
mediagraph get_share_status --id <share_id>
```

**Switch organizations:**
```bash
mediagraph reauthorize     # opens browser; pick a different org
```

**Generate a shareable link to an entity:**
```bash
# Have the asset id from a search? URL it:
mediagraph generate_url --type asset --id 17302979
# → https://dam.mer.fm/explore#/assets/<guid>

# Collection by slug, no autofetch needed:
mediagraph generate_url --type collection --slug doggies

# Tag — pass id (and optionally name for prettier slug):
mediagraph generate_url --type tag --id 609 --name Grandparent
```

**One-shot upload**

Check `submission` on the receipt. Storage folder and quick uploads marked
`automatic` are submitted during processing. Do not submit them again.
Processing can continue after the file transfer finishes.
```bash
mediagraph upload_file --file_path /path/to/photo.jpg
# Hosted CLI streams local files using multipart. To enable resume, start with
# --checkpoint NEW_FILE and use --resume FILE with the unchanged file after interruption.
```

**Batch upload across many calls** (agent owns the session lifecycle):
```bash
session=$(mediagraph create_upload_session --name "trip 2026")
guid=$(printf '%s' "$session" | jq -r .guid)
id=$(printf '%s' "$session" | jq -r .id)
mediagraph upload_files --upload_guid "$guid" --file_paths ./one.jpg --file_paths ./two.mov &&
  mediagraph set_upload_done --id "$id"
```

## Tips for agents

- For multi-step workflows, capture stdout into a variable and `jq` the IDs
  rather than re-querying.
- Follow `next_page` even after an empty page. `returned_count` counts
  visible results. Use `--all --limit N` to collect pages automatically.
- Run `<tool> --help` for the grant's current flags and descriptions.
- Recheck the active organization after a login change.

## Continuous folder sync

Use a REST login or PAT for sync. A hosted MCP grant cannot run it.

Mirror a remote storage folder to a local directory (or vice versa) and keep
them in sync on a schedule. Resilient to crashes and reboots: every run is
idempotent, state persists at `~/.mediagraph/sync/<name>/state.json`, and
in-flight ops are resumed on the next run.

Three modes:
- **download** — pull-only. Auto-fetch new assets and new
  `data_version_number` bumps. Metadata-only changes do NOT re-download.
- **upload** — push-only. Walk a local directory, hash + skip unchanged,
  upload new files preserving folder structure.
- **two-way** — both. Conflicts (both sides changed) land as
  `<file>.conflict-v<N>` next to the local file; the local edit is uploaded.

Setup:
```bash
mediagraph sync init my-pull --mode download \\
  --storage-folder-id 42 --local-path ~/Pictures/mediagraph \\
  --frequency hourly
mediagraph sync run my-pull          # one-shot reconciliation; safe to repeat
mediagraph sync install my-pull      # registers a launchd job (macOS)
mediagraph sync status my-pull       # JSON summary of last run
```

Harness options (pick one — the run command is the same in all cases):
- **OS scheduler (recommended)**: `mediagraph sync install <name>` writes a
  launchd plist to `~/Library/LaunchAgents`. Survives reboots, captures logs.
- **Coding-agent loop**: in Claude Code, `/loop 1h mediagraph sync run <name>`.
- **Long-running watcher**: `mediagraph sync watch <name>` — useful on a
  laptop when you want low latency without a cron.
- **Manual**: just run `mediagraph sync run <name>` whenever.

`MEDIAGRAPH_SYNC_ROOT` env var overrides the state directory if you need a
portable install or per-environment isolation.

## When NOT to use

- Public/anonymous browsing of share links — use the share link URL directly
  in a browser.
- Real-time visual editing in a chat thread — use the `search_assets_visual`
  tool through the MCP server (Claude Desktop) instead; the plain CLI is
  designed for scripting, not interactive UI.
