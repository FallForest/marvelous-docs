# mdocs CLI

`mdocs` is the command line client for Marvelous Docs. It talks to the versioned REST API
(`/api/v1`) documented in the source repository's `docs/API.md`, keeps its credentials in named
profiles, and supports document organization, structured writing, comments, history,
sharing, uploads and selected workspace operations.

- Zero runtime dependencies, Node.js >= 20, ESM. Building this monorepo requires Node.js >= 22.
- Human-readable tables on a TTY, machine-readable JSON envelopes with `--json`.
- Documented exit codes for scripts and CI.
- Shell completion for bash, zsh, fish, and PowerShell.

## Installation

Build from the repository root:

```sh
pnpm --filter @marvelous-docs/cli build
node packages/cli/dist/index.js --help
```

Run it through pnpm during development:

```sh
pnpm cli -- list
```

### Install from a standalone tarball

With source dependencies already installed, pack the CLI:

```sh
cd packages/cli
npm pack --offline
```

Packing builds the executable first. It stops if compilation fails rather than producing
an archive without the CLI. For example, after copying the tarball to a separate npm project:

```sh
npm install --offline --ignore-scripts --no-audit --no-fund ./marvelous-docs-cli-<version>.tgz
npm exec --offline -- mdocs --version
```

Replace `<version>` with the version in the generated filename. This only installs into the
current project. The installed package has no runtime dependencies or install script. In
this setup run `npm exec --offline -- mdocs <command>` instead of `mdocs` directly.

## Quick start

From the repository root, preview a [structured report](../../docs/examples/mdocs/rollout-decision.json)
without a server or credentials:

```sh
pnpm cli -- compose --input docs/examples/mdocs/rollout-decision.json --dry-run
pnpm cli -- --help --json
```

Examples below use `mdocs`. Substitute `pnpm cli --` when running from source; paths under
`docs/examples/` refer to the source checkout. In a standalone install, make your own JSON
report using the example below. For a deployed instance, set `MDOCS_SERVER` to its final HTTPS **base URL** (not `/api/v1`) and inject
`MDOCS_TOKEN` from a secret manager. No login command or saved profile is needed in that mode.
Alternatively, inject `MDOCS_PASSWORD` and run:

```sh
mdocs login --server https://docs.example.com --email you@example.com
mdocs whoami
mdocs tree --json
mdocs search "quarterly plan" --json
```

For piped input use `secret-reader | mdocs login --server URL --email EMAIL --password-stdin`,
where `secret-reader` stands for your own password manager. Never paste passwords or tokens into
command lines, history, chat, or logs. Login stores a bearer token in a local profile, not the
password. Protect the config file; it is **not encrypted**. Use a separate profile per deployment.
Requests reject redirects, saved credential/server mismatches and non-HTTPS URLs except loopback.
The server enforces your account's normal permissions.

## Compose, preview and edit native content

```sh
# Preview sends content to your selected Docs server but saves no document.
mdocs compose --input docs/examples/mdocs/rollout-decision.json --preview decision.html
# These two commands create documents. Capture data.document.id and version.
mdocs compose --input docs/examples/mdocs/rollout-decision.json --json
mdocs create --title "Weekly review" --markdown docs/examples/mdocs/project-weekly-review.md --json
```

For AI generation, write a UTF-8 JSON file or pipe it with `--input -`. `--dry-run` returns
the proposed native request locally, not a saved document. `--title` overrides the title;
`--parent ID` chooses a folder. Each section requires a heading and at least one content field.
Paragraphs separate at blank lines. The optional summary is a quotation; section headings,
bullets, tables and tasks are real editor nodes, not a rendered image.

```json
{
  "title": "Release review",
  "summary": "Keep the pilot limited until the export check passes.",
  "sections": [
    {
      "heading": "Readiness",
      "body": "The import check is complete.",
      "bullets": ["Review any failed export before rollout."],
      "table": {"columns":["Check","Passed","Total"],"rows":[["Import",100,100],["Export",98,100]]},
      "tasks": [{"text":"Check import","checked":true},{"text":"Re-test export","checked":false}]
    }
  ]
}
```

Table headers are bold. Fully numeric columns use right-aligned paragraphs in the native
document. Use distinct, nonempty column labels and at least one data row. Cells may contain
strings, finite numbers or booleans, rendered as text; use `""` for a blank. Unknown fields,
missing/extra cells and invalid types are rejected, not silently dropped. Limits: 50 columns,
1,000 rows and 10,000 cells **including** the header. To append a complete table, save just the
`{"columns":[...],"rows":[...]}` object as `metrics.json`.

```sh
mdocs read DOCUMENT_ID
# Choose a change. Replace N with the version from the latest read before EACH write.
mdocs update DOCUMENT_ID --expected-version N --append-table-data metrics.json
mdocs update DOCUMENT_ID --expected-version N --append-markdown notes.md
mdocs table set DOCUMENT_ID --table 1 --row 2 --column 2 --value 99 --expected-version N
mdocs update DOCUMENT_ID --expected-version N --parent root
# This replaces the entire title and body, not just one section.
mdocs compose --replace DOCUMENT_ID --expected-version N --input report.json
```

`table set` counts top-level tables, rows (including headers) and columns from **1**. Use
`--clear` instead of `--value` to empty a cell. A rich/linked cell or a table with merged
cells needs native JSON editing. For a safe edit, read the latest version, export JSON,
edit it and submit it with the version originally read. Exit 5 means stop, re-read and
reconcile; do not blindly retry. Both `create` and `update` also accept `--append-h2`,
`--append-text`, `--append-task`, `--append-table 3x3`, image and code blocks; see `--help`.
Choose **one** source: append blocks, native JSON, Markdown replacement, or a create template.

**Scope:** this is a REST client, not a live co-editing session or a replica of every web
control. Use native JSON for lossless table structure, spans and widths. HTML is a reading
format (this server exports spans); Markdown does not carry merged cells or rich attributes.
File uploads are not DOCX/PDF imports. Browser print/PDF workflows and bulk trash maintenance
are not CLI commands.

**Windows PowerShell:** before piping UTF-8 JSON containing Chinese to `ConvertFrom-Json`,
use `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`. Prefer `--output`
for file exports. For UTF-8 text piped *into* a native command also set
`$OutputEncoding = [Console]::OutputEncoding`.

### Append records to an existing table

```json
{"rows":[["October",24,true],["November",26.5,false]]}
```

```sh
mdocs table append-rows DOCUMENT_ID --table 2 --input new-rows.json --expected-version 7 --json
```

This extends the chosen table instead of creating a separate one. Table numbers start
at 1 among top-level tables. Supply the version from `mdocs read` or `mdocs blocks list`
and match the existing column count. Use UTF-8 JSON (1 MiB max), or `--input -` for stdin.
Rows accept strings, finite numbers and booleans, stored as editable text. Use `""`
for a blank cell. Existing rows, column widths, explicit column alignment and other
blocks are preserved; the new cells do not copy neighboring text or marks. Merged
or ragged tables are rejected, as are stale versions and rows that would exceed the
normal table size limit. JSON returns the table number, added/total row counts and
new document version. Use native JSON export/edit for manual merged-table changes.

## Inspect or replace a specific passage

Use `blocks list` instead of reading the whole body when you only need the document's
structure. Each result includes its one-based top-level index, node type, optional
heading level, and a short text preview. It does not change the recent list.

```sh
mdocs blocks list DOCUMENT_ID --limit 100 --json
mdocs blocks list DOCUMENT_ID --start 101 --json
mdocs blocks replace DOCUMENT_ID --start 4 --end 5 --expected-version 7 --markdown revision.md --json
```

Follow `data.nextStart` until it is null. Indexes refer to the returned `data.version`;
restart from the first page if it changed. A table or list counts as one top-level block.
`--end` is inclusive and defaults to `--start`. For exact native formatting, use
`--input fragment.json` with a `schemaVersion: 1` DocJson object containing only the
replacement blocks. Both input flags support `-` for UTF-8 stdin and cannot be combined.

`blocks replace` writes immediately. It requires at least one replacement block and
preserves the native nodes outside the selected range. For individual table cells,
use `table set`. An exit code 5 means the document changed; re-list before retrying.
The edit does not retarget existing comment anchors. If an edited area has anchored
comments, check them afterward.

## Batch organization for AI agents

Use `mdocs read` or `mdocs list --json` to collect document IDs and current versions.
Prepare a reviewable UTF-8 JSON plan, then run:

```sh
mdocs batch update --input changes.json --json          # Offline, no credentials or document writes
mdocs batch update --input changes.json --apply --json  # Explicit writes to the selected server
```

```json
{
  "updates": [
    {
      "id": "8b18f848-77e7-43f4-b358-c0631875fc2b",
      "expectedVersion": 4,
      "title": "2027 · Release checklist",
      "parentId": "7d9b2557-22ed-4072-b6ab-a2f90fd78414"
    },
    {
      "id": "23cf3029-ce39-473d-80ce-b397a0c5d6d3",
      "expectedVersion": 2,
      "parentId": null
    }
  ]
}
```

- Plans support 1–50 distinct UUIDs and at most 1 MiB. Use `--input -` for stdin.
  Each entry must include the version you read and at least one of `title`, `parentId`
  or native `content`. Omitted fields aren't sent; `parentId: null` moves to the root.
- `content` is the full body as returned by `mdocs export ID --format json`, not a patch.
  An offline run checks the plan shape. `--apply` first validates *all* replacement bodies with
  the target server's no-save render endpoint, then uses the same version and permission checks
  as `mdocs update`. A server without that validation endpoint can still run title/move batches.
- Changes are **not atomic**. Each item is processed in file order. An item can fail even if
  others succeed. This command cannot create, share, trash or delete documents.
- JSON on stdout keeps the original order in `data.results`. `planned` is a local preview;
  `updated` has a confirmed new `version`; `conflict` means stale; `failed` means rejected.
  `unconfirmed` means a network/server error left the outcome unknown; subsequent items are
  `skipped`. Always examine the report before retrying. Never replay a partial batch unchanged.
- Report `ok` is false if any item fails. The process exits 5 if any item conflicted; otherwise
  it returns the first failure's exit code. An invalid plan or rejected content validation
  emits a JSON error on stderr and sends no document writes.

## Global options

Global options are accepted before or after the command name.

| Option | Description |
| --- | --- |
| `--server URL` | Server base URL; overrides the active profile and `MDOCS_SERVER`. |
| `--token TOKEN` | Bearer token; overrides the active profile and `MDOCS_TOKEN`. |
| `--profile NAME` | Profile to use; overrides `MDOCS_PROFILE` and the default profile. |
| `--json` | Emit a machine-readable JSON envelope instead of a table. |
| `--quiet` | Suppress confirmations and notes; data and errors are still printed. |
| `--no-color` | Disable ANSI colours even when stdout is a TTY. |
| `--version` | Print the CLI version and exit 0. |
| `--help` | Print help for the CLI or for a command and exit 0. |

## Environment variables

| Variable | Description |
| --- | --- |
| `MDOCS_SERVER` | Server base URL; overrides the profile value. |
| `MDOCS_TOKEN` | Bearer token; overrides the profile value. |
| `MDOCS_PASSWORD` | Password for `mdocs login`. |
| `MDOCS_PROFILE` | Profile name used when `--profile` is absent. |
| `MDOCS_CONFIG_DIR` | Configuration directory (see below). |
| `MDOCS_CHECK_UPDATES` | Set `1` to opt in to advisory update checks against your server. Off by default. |
| `NO_COLOR` | Any value disables ANSI colours, like `--no-color`. |

## Configuration

The config file lives at:

- Windows: `%APPDATA%\mdocs\config.json`
- Linux/macOS: `$XDG_CONFIG_HOME/mdocs/config.json` or `~/.config/mdocs/config.json`
- Any platform: `$MDOCS_CONFIG_DIR/config.json`

Profiles keep several servers or accounts apart:

```json
{
  "version": 1,
  "defaultProfile": "default",
  "profiles": {
    "default": { "server": "https://docs.example.com", "token": "<jwt>" },
    "ci": { "server": "https://staging.example.com", "token": "<jwt>" }
  },
  "updateCheckedAt": 1767225600000
}
```

- The directory is created with mode `0700` and the file with mode `0600` (POSIX).
- The previous `{ "server": ..., "token": ... }` file is migrated to
  `{ version: 1, defaultProfile, profiles }` on the next read and written back automatically.
- Selecting an unknown profile is a usage error (exit code 2).
- `mdocs login --profile NAME` creates the profile when it does not exist yet.

## Output conventions

- **Tables** are aligned on a TTY and in pipes; colours are added only when stdout is a TTY,
  `NO_COLOR` is unset, and `TERM` is not `dumb`. `--no-color` forces them off.
- **--json** prints `{ "ok": true, "command": "<name>", "data": { ... } }`.
- **Document payloads** stay raw so they can be piped: `read` prints the full Document object,
  `export` (default format `json`) prints the `DocJson` object, and `versions show` /
  `export --format markdown|html` print the payload itself.
- `--output FILE` writes to a file (`-` means stdout). Without `--output` the payload goes to stdout.
- `--quiet` silences confirmations such as `Created ...` and `Wrote ...`, not data or errors.

## Commands

Every command supports `--help`.

### Authentication

#### mdocs login

```
mdocs login --server URL (--email EMAIL [--password-stdin] | --token TOKEN) [--profile NAME]
```

Use `--password-stdin` or inject `MDOCS_PASSWORD`. With the compatibility `--token` flag the
token is verified against `GET /me` before it is saved. The token is never printed.

```sh
mdocs login --server https://docs.example.com --email ada@example.com
mdocs whoami --json
```

#### mdocs logout

```
mdocs logout [--profile NAME]
```

Removes the saved token; the server URL stays for the next login.

#### mdocs whoami

```
mdocs whoami
```

Shows the authenticated user (`GET /me`) plus the active profile and server.

#### mdocs doctor

```
mdocs doctor
```

Runs three checks: server reachability (`GET /healthz`), the token (`GET /me`), and the
server version (`GET /system/version`). Exit code 3 means the server is unreachable or
unhealthy, 4 means the token was rejected.

#### mdocs completion

```
mdocs completion bash|zsh|fish|powershell
```

Prints a completion script on stdout:

```sh
mdocs completion bash > /etc/bash_completion.d/mdocs
mdocs completion zsh > ${fpath[1]}/_mdocs
mdocs completion fish > ~/.config/fish/completions/mdocs.fish
mdocs completion powershell | Out-String | Invoke-Expression
```

### Documents

#### mdocs list

```
mdocs list [--folder ID] [--trash] [--favorites] [--recent] [--json]
```

Lists documents and folders (newest first) with the columns
`ID`, `TITLE`, `KIND`, `VERSION`, `UPDATED`. `--folder` keeps the direct children of a
folder. `--trash`, `--favorites`, and `--recent` use the matching API endpoints and are
mutually exclusive.

```sh
mdocs list
mdocs list --trash --json
mdocs list --folder FOLDER_ID
```

#### mdocs tree

```
mdocs tree
```

Prints the hierarchy built from `parentId`, folders suffixed with `/` and every id dimmed.

#### mdocs search

```
mdocs search QUERY [--scope all|title|content] [--limit N]
```

Case-insensitive search. `--scope` defaults to `all`, `--limit` accepts 1-100. Snippets are
rendered with collapsed whitespace.

```sh
mdocs search "quarterly plan"
mdocs search roadmap --scope title --json
```

#### mdocs create

```
mdocs create --title TITLE [--folder ID|--parent ID] [--template ID] [--input FILE|-] [--markdown FILE|-]
```

Without `--input`, `--markdown`, or `--template` the document starts blank. `--template` resolves the
template through `GET /templates` and creates the document with its content.
`--markdown` is converted by `POST /documents/import`.

```sh
mdocs create --title "Project notes"
mdocs create --title "Weekly report" --template weekly-report
mdocs create --title "Notes" --markdown notes.md --parent FOLDER_ID
cat document.json | mdocs create --title "Restored" --input -
```

#### mdocs mkdir

```
mdocs mkdir TITLE [--parent ID|--folder ID]
```

Creates a folder, optionally inside another folder. Folders are the only valid
document parents; `mdocs update` can rename or move them like documents.

```sh
mdocs mkdir "Projects"
mdocs mkdir "2026" --parent FOLDER_ID
```

#### mdocs read

```
mdocs read ID [--visit] [--output FILE|-]
```

Prints the full Document object, including `content` and the current `version`.
Only `--visit` records this read in recent documents.

#### mdocs export

```
mdocs export ID [--format json|markdown|html] [--output FILE|-]
```

`json` (default) prints the `DocJson` object, exactly like earlier releases.
`markdown` and `html` come from `GET /documents/:id/export`.

```sh
mdocs export DOCUMENT_ID > document.json
mdocs export DOCUMENT_ID --format markdown --output notes.md
mdocs export DOCUMENT_ID --format html | less
```

#### mdocs import

```
mdocs import FILE [--title TITLE] [--parent ID]
```

`.md` and `.markdown` are converted by `POST /documents/import`; `.json` is treated as Tiptap
JSON. `-` reads stdin and sniffs the format.

```sh
mdocs import notes.md
mdocs import document.json --title "Imported"
cat notes.md | mdocs import -
```

#### mdocs update

```
mdocs update ID --expected-version N [--title TITLE] [--parent ID|root] [--input FILE|- | --markdown FILE|- | --append-*]
```

`--expected-version` enables optimistic concurrency. A stale version returns HTTP 409
`VERSION_CONFLICT` and exit code 5: read the latest document, review the change, and retry.

```sh
mdocs update DOCUMENT_ID --expected-version 3 --title "Renamed"
mdocs read DOCUMENT_ID
mdocs export DOCUMENT_ID --format json --output doc.json
# After editing doc.json, supply the version from the preceding read.
mdocs update DOCUMENT_ID --expected-version N --input doc.json
```

#### mdocs duplicate

```
mdocs duplicate ID [--title TITLE] [--parent ID]
```

Copies a document; the default title is `"<title> (copy)"`.

#### mdocs trash and mdocs delete

```
mdocs trash ID
mdocs delete ID
```

Moves a document to the trash (owners only). `delete` is an alias.

#### mdocs restore

```
mdocs restore ID
```

Restores a trashed document.

#### mdocs purge

```
mdocs purge ID --yes
```

Permanently deletes a trashed document. Without `--yes` the command refuses with exit code 2.

#### mdocs favorite

```
mdocs favorite ID --on|--off
```

Adds or removes the document from the caller favourites.

### Comments

```
mdocs comments list ID
mdocs comments add ID --body TEXT [--parent COMMENT_ID | --from N --to M [--quote TEXT]]
mdocs comments edit ID COMMENT_ID --body TEXT
mdocs comments remove ID COMMENT_ID --yes
mdocs comments resolve ID COMMENT_ID
mdocs comments reopen ID COMMENT_ID
```

```sh
mdocs comments add DOCUMENT_ID --body "Can we split this section?"
mdocs comments resolve DOCUMENT_ID COMMENT_ID
```

### Versions

```
mdocs history ID [--limit N] [--cursor TOKEN]
mdocs versions list ID [--limit N] [--cursor N]
mdocs versions show ID VERSION_ID
mdocs versions restore ID VERSION_ID --expected-version N
```

`history` combines activity with snapshots. `versions show` prints the metadata plus the stored `DocJson`; `versions restore` is an
optimistic-concurrency write and returns exit code 5 on a conflict.

### Sharing

```
mdocs links list ID
mdocs links create ID --yes [--days N] [--permission viewer|commenter]
mdocs links revoke ID LINK_ID --yes
mdocs share list ID
mdocs share grant ID --user UUID --role viewer|editor|owner
mdocs share revoke ID --user UUID
mdocs share restrict ID --on|--off
```

`links` manages public links, distinct from member permissions. Default expiry is 7 days
(1-365). Anyone holding the link can read the document. Creation reveals the URL/token **once**;
never log its output. List returns only metadata. Revoke by link ID, not token.

`share list` prints the `restricted` flag and the explicit permissions.
Granting a role turns `restricted` on. Because `PUT /documents/:id/acl` requires a `userId`,
`share restrict` re-sends the caller owner role together with the new `restricted` value.

### Workspace

| Command | Description |
| --- | --- |
| `mdocs members` | List workspace members. |
| `mdocs invite EMAIL [--role member|admin]` | Create a one-time invite (administrators). Prints the invite token and expiry. |
| `mdocs templates` | List built-in templates (blank, meeting-notes, weekly-report, project-plan, product-spec, release-notes). |
| `mdocs stats` | Workspace counters (documents, folders, members, open comments, trash, versions). |
| `mdocs activity ID [--limit N]` | Activity log of a document (view, edit, restore). |
| `mdocs upload FILE` | Upload a file and print its absolute URL. |

Uploads send the raw body to `PUT /uploads` with a content type derived from the extension
(`.png`, `.jpg`/`.jpeg`, `.gif`, `.webp`, `.pdf`; anything else is
`application/octet-stream`) and `X-File-Name`. Files are limited to 20 MB.

```sh
URL=$(mdocs upload diagram.png)
```

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success. |
| 1 | Unexpected failure (for example an unreadable config file). |
| 2 | Usage error: unknown command or option, missing value, invalid argument. |
| 3 | Network or server failure, including timeouts and 5xx responses. |
| 4 | Authentication or permission failure (401, 403). |
| 5 | Version conflict: `--expected-version` did not match the stored document. |
| 6 | Not found: document, folder, version, comment, template, or upload. |

The CLI never retries writes. Each request uses an `AbortSignal` timeout (20 s for API calls,
120 s for uploads) and reports a single, readable failure.

## CI usage

```sh
export MDOCS_SERVER=https://docs.example.com
export MDOCS_TOKEN="$MDOCS_JWT"
mdocs list --json | jq -r '.data.documents[].id'
mdocs create --title "Release $CI_COMMIT_TAG" --template release-notes --json
mdocs export "$DOC_ID" --format markdown --output CHANGELOG.md
```

No config file is needed when `MDOCS_SERVER` and `MDOCS_TOKEN` are set. Add `--json` for stable
payloads and rely on exit codes instead of parsing messages. Tokens expire after 12 hours;
mint a new one with `mdocs login` or the API.

## stdin and stdout conventions

- Markdown, native JSON and text piped on stdin must be valid UTF-8 (with or without a BOM).
  If a file was saved as GBK, another legacy encoding or UTF-16, save it as UTF-8 first.
  Encoding errors exit 2 before saving content; the CLI never substitutes broken characters.
  Binary file uploads are unaffected.
- `--input -`, `--markdown -`, and `import -` read stdin; the CLI refuses to block when stdin is a TTY.
- `--output -` or an omitted `--output` writes to stdout.
- Data goes to stdout; diagnostics, warnings, and errors go to stderr.
- `--json` envelopes are pretty-printed with two spaces and a trailing newline.

## Troubleshooting

```sh
mdocs doctor              # server, token, version
mdocs whoami              # active profile and user
mdocs doctor --json       # same checks for scripts
```

- `exit 5` - the document changed: `mdocs read ID`, review, then retry with the current version.
- `exit 4` - the token expired or the account lacks the required role.
- `exit 3` - the server is unreachable, timed out, or returned 5xx.
- `Unknown profile` - run `mdocs logout --profile NAME` or `mdocs login --profile NAME ...`.
- Optional update checks are disabled by default; opt in with `MDOCS_CHECK_UPDATES=1`.

## Local verification

From the repository root with workspace dependencies installed, run the unit tests and an
standalone archive check, then exercise the compiled CLI against loopback Fastify and PGlite
with synthetic examples:

```sh
pnpm test:cli
npm --prefix packages/cli run verify:package
pnpm --filter @marvelous-docs/server exec node --import tsx ../../scripts/verify/verify-mdocs.mjs
```
