# Marvelous Docs

Self-hosted collaborative cloud documents for small teams. One pnpm monorepo holds the React web client, the Fastify API with its Yjs collaboration service, and the `mdocs` command line client. Everything runs on one Docker Compose stack behind Caddy, stores data in PostgreSQL, and speaks a versioned JSON API documented in [docs/API.md](docs/API.md).

## Features

- **Documents and folders** - nested tree, drag-free move by `parentId`, folders keep documents organised.
- **Real-time collaboration** - Yjs CRDT editing over the `/collab` WebSocket; the server persists Yjs state and a Tiptap JSON projection.
- **Rich Tiptap editor** - headings, lists, task lists, tables, code blocks, links, colours, highlights, underline, plus a template picker, export menu, and move dialog.
- **Command palette and workspace views** - keyboard-driven command palette, search page, activity panel, version preview, workspace statistics cards.
- **AI assistant** - streaming answers, inline flow diagrams and charts, private conversation history, file analysis, cited web search, and image generation with Snake while you wait.
- **AI projects and sharing** - group conversations into projects with per-project instructions and up to 20 project sources, invite workspace members to a shared project with `chat` or `edit` roles, move chats between projects, and delete a project together with its conversations.
- **Comments** - threaded, anchored, resolvable; open/ resolved status per thread.
- **Version history** - every REST write, version restore, and persisted collaboration snapshot appends a snapshot; restore with optimistic concurrency.
- **Search** - case-insensitive title and content search with highlighted snippets.
- **Favorites, recent, trash** - favourite documents and folders, 50 most recently opened documents, and a trash that empties itself: delete is recoverable for `TRASH_RETENTION_DAYS` (default 30), the sweep runs at boot and every 15 minutes, and the bin can still be emptied in one click.
- **Templates** - built-in meeting notes, weekly report, project plan, product spec, release notes.
- **Markdown import and export** - import Markdown to Tiptap JSON, export Markdown, standalone HTML, or raw JSON.
- **Sharing and ACL** - workspace roles (`admin`, `member`) plus per-document `owner`/`editor`/`viewer` ACL with restriction per document.
- **Admin and updates** - invite-based onboarding, workspace statistics, in-app update check and one-click update through the internal update agent.
- **CLI** - `mdocs` covers documents, folders, templates, import/export, comments, versions, sharing, favorites, trash, search, activity, workspace stats, members, invites, uploads, and shell completion; the full command reference is [packages/cli/README.md](packages/cli/README.md).

## Architecture

Component acceptance criteria and current product gaps are tracked in
[docs/PRODUCT-CONTRACTS.md](docs/PRODUCT-CONTRACTS.md).

```
                        Internet
                           |
                    +------+-------+
                    |    Caddy     |  TLS termination, automatic certificates
                    |  :80 / :443  |
                    +------+-------+
                           |
                    +------+-------+
                    |    nginx     |  static web bundle (apps/web/dist)
                    |     :80      |  proxies /api -> api:3000, /collab -> api:1234
                    +------+-------+
                           |
        +------------------+------------------+
        |                                    |
+-------+-------+                    +-------+--------+
|  api          |                    |   postgres     |
|  Fastify :3000|  <---+             |   :5432        |
|  y-websocket  |      |             |  documents,    |
|  :1234        |      |             |  versions,     |
+-------+-------+      |             |  comments, acl |
        |              |             +----------------+
        |              |
        |        +-----+----------------+
        |        | /data/uploads volume |
        |        +----------------------+
        |
+-------+----------------+
|  updater :8080         |  internal only, docker socket + compose project
|  update.sh equivalent  |
+------------------------+
```

The browser talks to the API through nginx on the same origin, so no CORS
configuration is required for the bundled client. Browsers authenticate the
WebSocket with `?token=<jwt>` because WebSocket handshakes cannot carry a
custom header.

## Quick start (development)

Requirements: Node.js 22+, pnpm 11+, Docker Compose.

```sh
git clone <repository-url> && cd marvelous-docs
corepack enable            # or: npm i -g pnpm@11
pnpm install
cp .env.example .env       # fill in the required secrets
docker compose up -d postgres
pnpm dev                   # API on :3000/:1234 and Vite on :5173 in parallel
```

Set at least `DATABASE_URL`, `JWT_SECRET`, `BOOTSTRAP_ADMIN_EMAIL`, and
`BOOTSTRAP_ADMIN_PASSWORD` in `.env` before the first start; the schema is
applied automatically and the bootstrap administrator is created once. Vite
proxies `/api` and `/collab` to the local API, so open the URL it prints and
sign in with the bootstrap account.

Prefer separate terminals? `pnpm dev:server` and `pnpm dev:web` do the same
thing without `--parallel`. Details and troubleshooting: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## AI assistant (optional)

Configure an OpenAI-compatible endpoint in the server-side `.env` and restart
the API. Sign in, then open **AI 助手** from the workspace sidebar. The server
uses `/chat/completions` for conversation and `/images/generations` for images.
Leave `AI_IMAGE_MODEL` empty for chat only. The image URL and key inherit the
chat values when left empty.

```sh
AI_API_BASE_URL=https://api.openai.com/v1
AI_API_KEY=replace-with-provider-key
AI_CHAT_MODEL=gpt-5-mini
# Optional chat models shown by deployments that expose a model picker.
AI_CHAT_MODELS=
# Optional model with Responses API web search and file input.
AI_RESPONSES_MODEL=
# Optional independent image endpoint; chat URL/key are used when empty.
AI_IMAGE_API_BASE_URL=
AI_IMAGE_API_KEY=
AI_IMAGE_MODEL=gpt-image-2.6-flare
AI_IMAGE_EDIT_ENABLED=true
# Optional Realtime model for live voice; leave empty to disable it.
AI_REALTIME_MODEL=
# Optional model that transcribes the user's spoken words during live voice.
AI_REALTIME_TRANSCRIPTION_MODEL=
AI_TIMEOUT_MS=120000
AI_CLASSIFIER_TIMEOUT_MS=10000
```

Enable `AI_RESPONSES_MODEL` to add web search with source links, image
analysis, and document attachments. Enable `AI_IMAGE_EDIT_ENABLED` if the
image endpoint supports `/images/edits`. These controls follow the server's
capabilities. `AI_REALTIME_MODEL` enables live voice; set
`AI_REALTIME_API_BASE_URL` and `AI_REALTIME_API_KEY` only when the Realtime
endpoint and credentials differ from the chat ones. Conversations and their
files live in the database under the signed-in account. The UI supports
opening, searching, renaming, archiving, and deleting conversations, as well
as branching and browsing reply versions. In **对话记录**, the row's ⋯ menu
offers **置顶对话** (**取消置顶** once pinned) to keep a conversation at the top
of the list.

Unsent composer text in a regular conversation is saved locally in the current
browser. Each saved conversation and each project's new-conversation composer
has its own draft. The **草稿** label marks unsent text in conversation history.
Temporary chats keep their unsent text in memory until the session ends.

In the composer's **添加工具** menu, **从附件库添加** finds files you previously
uploaded and attaches them to the current conversation. **从文档库引用** uses
workspace documents with their existing access rules.

Use the arrows beside an edited question or regenerated answer to view its
alternatives and the conversation that follows each one. Sending a new
question continues from the displayed alternative and keeps the prior
conversation in history. The conversation's **历史版本** menu opens
the full snapshots for browsing and restoring.

Use **朗读回复** below a finished text answer to listen with a local voice
installed on your device. Playback has pause, resume, and stop controls.
It uses the browser's speech synthesis and needs no provider setting.

Select text in a reply and choose **引用并追问** to attach the excerpt to the
next question in the same chat. The excerpt stays with that question in
saved history. Use **选段继续写作** from the same selection menu to open the
excerpt as an editable draft.

On a wide screen, **编辑稿件** in a reply's menu opens the draft beside the
full-page conversation. Use **放大编辑** for a larger editing surface. Follow-up
questions in the side-by-side view use the latest saved text of that draft.

**Projects and sharing.** In **AI 助手**, **新建项目** creates a project owned
by the signed-in account. A new project starts private to its owner. Ordinary
conversations also stay private to their author. **共享项目**, in the active
project's history header, lists the current members and invites another current
member of the same workspace as **仅查看** (`chat`) or **可编辑** (`edit`).
Invitations reach current workspace members only. The app sends no email and
creates no public project link. Workspace administrators have no bypass into a
project they do not own or were not invited to.

The owner may change a member's role, remove a member, and delete the project.
An `edit` member may invite members, change **项目指令**, and add or remove
**项目资料** after confirming the removal. A `chat` member may read the
project's ongoing conversations and project material, download attachments,
create their own chats, and leave the project. Each chat keeps its author. Only
that author may edit, rename, pin, move, or delete it. Any member may leave at
any time. Once shared, a project stays shared and keeps project-only memory
even when every member leaves.

**项目设置** edits the project name (up to 80 characters) and its **项目指令**
(up to 4,000 characters). The owner may change both. An `edit` member may
change only the instructions. Project instructions replace the account's global
AI preferences for that project's chats. They are not appended to the account's
custom instructions. For image generation the project instructions are appended
to the prompt sent to the image provider. Chat history keeps your original
prompt and does not show the project instructions.

**项目记忆范围** in **项目设置** controls the history available to a project
conversation. **关闭跨对话参考** uses the current conversation, project
instructions, and **项目资料**. **仅项目记忆** also uses relevant excerpts from
other ongoing chats in the same project. Those chats stay isolated from history
reference outside the project. A private project in **默认记忆** can also use
saved account memories and eligible account history. Enable both
**参考我保存的记忆** and **参考历史对话** under **设置 → AI 个性化** for
cross-conversation recall. New projects start with **仅项目记忆**. The first
successful invitation locks the project to that mode, with relevant ongoing
chats from project members eligible for recall.

**项目资料**, the button beside **项目设置** in the active project's history
sidebar, holds up to 20 data-only sources for the project: paste text, upload a
file, or use **添加到项目资料**, the reply action next to copy and regenerate, to
snapshot that reply. A reply can only be added from a chat in the same project, and adding the same message again reuses the existing entry instead of duplicating it. The owner and `edit` members may add a source and remove one after confirming the removal. Every current member may read the list and download a stored file. Each file is limited to 8 MiB and each text to 24,000 characters, with 64 MiB shared across the project. Text and raster image sources preview in the panel; any other file downloads. Nothing is fetched from a URL.

Text and reply sources are sent to the model as text; binary files need `AI_RESPONSES_MODEL`. For each turn the assistant receives a bounded, ranked selection of the project's sources and may refer to them by name; it does not always cite or link them. One project never sees another project's material. Removing a source in **项目资料** frees it immediately.

A new chat started while a project is open is created in that project. In a
shared project, every member sees the project's ongoing chats, and each member
creates their own. A chat belongs to its author, so only that author may rename,
pin, move, archive, or delete it. The per-chat ⋯ menu offers **移动到项目** to
choose another project and **移出项目** to return a chat to the unassigned list.
A move changes membership only: the transcript, version, pin, and timestamps
stay as they were. Conversation autosave never moves a chat, so use the ⋯ menu
(or the project endpoint) to change it.

**对话记录** shows one scope at a time: the open project's chats, or the
unassigned chats when no project is open. In a shared project the scope contains
every member's ongoing chats. Search follows the same scope; searching a project
matches only that project's titles and message content, and the unassigned view
does not include project chats.

**删除项目** in **项目设置** is available to the owner, including for a shared
project. It is an explicit destructive action: it deletes the project and every
conversation assigned to it. Move conversations out first if they should be
kept. Deleting an individual chat does not delete its project. A member who is
not the owner can leave the project from **共享项目**.

Workspace administrators can verify the configuration on demand from
**管理中心 → AI 连接检查**, the admin section alongside these AI settings.
**对话模型** sends one fixed, short, live streaming completion; **图片模型**
only checks that the configured image model id appears in the provider's
authenticated `GET /models` list and never generates an image. Each caller is
limited to 8 checks per 60 seconds, and the result is
`{ ok, target, model, latencyMs }` or a safe error. Provider URLs, keys,
output text, and response bodies stay server-side. See the
[endpoint contract](docs/API.md#post-systemai-check).

The assistant can also show a small interactive formula demo for the
Pythagorean theorem, circle area, or the ideal gas law, letting you change the
inputs and see the result update. Ask, for example:
“用可交互的公式演示解释勾股定理，并试试 a=3、b=4。”

The **图表选项** menu on bar, pie, line, and scatter charts switches between
the plot and its data table, copies the values for a spreadsheet, and
downloads the chart as a PNG. Inserting the figure into a document keeps the
same chart and menu.

The assistant also offers a voice entry in the composer, conversation sharing
as a public snapshot whose links can be revoked, personalization, and
temporary chat. A chat assigned to a shared project cannot be shared this way.
An existing snapshot link stops resolving while its chat is assigned to a
shared project. Temporary chat stays in the current window and becomes a
regular conversation only when you explicitly choose Save; generated images,
temporary attachments, and retained versions save with the conversation on that
explicit action. Files chosen for a temporary chat stay in your browser until
they are sent to the configured model, and only an explicit Save stores them in
the private chat and file tables.

Attached or sent UTF-8 CSV files can be opened with **预览表格**: the preview
pages through the source rows (the first 5,000 rows for large files) and draws a
line chart from the numerical column you select, using that column's values on
the current page.

Live voice needs a provider that supports Realtime
WebRTC. In a call, recent text from the same conversation is used as context
and you can keep typing in that chat; where the provider returns them, final
voice transcripts return to the same chat.

For endpoint contracts, see [docs/API.md](docs/API.md).

## Production deployment

```sh
cp .env.example .env       # DOCS_DOMAIN, POSTGRES_PASSWORD, JWT_SECRET, admin, UPDATE_AGENT_TOKEN
docker compose up -d --build
docker compose ps
```

Caddy obtains a certificate for `DOCS_DOMAIN` (use `localhost` for a local
instance and its local CA). Database rows live in the `postgres_data` volume and
uploads in `uploads_data`. To run released images instead of local builds, set
`API_IMAGE`/`WEB_IMAGE`/`APP_VERSION` and use `docker compose pull && docker compose up -d`.
The internal `updater` service performs the same backup, pull, migration,
restart, and `/healthz` verification as `scripts/deploy/update.sh`; it is never
exposed through Caddy.

Full guide - TLS, updates, upgrades, rollback, observability: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## CLI quick start

```sh
pnpm --filter @marvelous-docs/cli build
# Offline, no credentials or writes:
pnpm cli -- compose --input docs/examples/mdocs/rollout-decision.json --dry-run
# Inject MDOCS_PASSWORD securely first, or skip login with MDOCS_SERVER and MDOCS_TOKEN.
pnpm cli -- login --server https://docs.example.com --email you@example.com
pnpm cli -- whoami
pnpm cli -- tree
# Server preview only; omit --preview decision.html to create a new, editable report.
pnpm cli -- compose --input docs/examples/mdocs/rollout-decision.json --preview decision.html
pnpm cli -- create --title "Weekly report" --template weekly-report
pnpm cli -- import notes.md --parent <folder-id>
pnpm cli -- search "quarterly" --scope all
pnpm cli -- update <document-id> --expected-version 3 --input doc.json
pnpm cli -- export <document-id> --format markdown --output notes.md
pnpm cli -- comments add <document-id> --body "Can we split this section?"
pnpm cli -- versions list <document-id>
pnpm cli -- share grant <document-id> --user <member-id> --role viewer
pnpm cli -- trash <document-id>
```

The token is stored in the platform config directory (`%APPDATA%\mdocs` on
Windows, `~/.config/mdocs` elsewhere); `MDOCS_SERVER`, `MDOCS_TOKEN`,
`MDOCS_PASSWORD`, `MDOCS_PROFILE`, and `MDOCS_CONFIG_DIR` override it in
automation. `mdocs --help` lists every command; the reference lives in
[packages/cli/README.md](packages/cli/README.md) and the endpoint mapping in
[docs/API.md](docs/API.md#cli-mapping).

## Testing and linting

```sh
pnpm lint        # eslint . (flat config, whole monorepo)
pnpm lint:fix    # same, with --fix
pnpm typecheck   # pnpm -r typecheck (tsc per package, no bundles)
pnpm test        # pnpm -r test (node:test suites in every package)
pnpm test:server # server unit tests only
pnpm test:web    # web helper tests only
pnpm test:cli    # CLI tests only
pnpm build       # type-check and bundle every package
pnpm clean       # remove dist output and tsbuildinfo files
```

CI runs these on every push and pull request (`.github/workflows/ci.yml`),
plus `node scripts/release/bump-version.mjs --check` and a separate
browser job. The checks live in `ci-checks.yml` because the release
workflow calls the same file:

```sh
pnpm verify:browser   # six headless-Chrome verifiers from scripts/verify/*.mjs
```

The verifiers need a real Chrome, and `CHROME_PATH` when it is not at the
Windows default; CI installs CJK fonts first, because they measure geometry
around Chinese text.

## Repository layout

```
apps/
  server/          Fastify API, Yjs collaboration server, SQL migrations, Dockerfile
                   src/core (config, pool, http, security) + src/domain (rules) + src/routes
  web/             React + Vite + Tiptap client, nginx config, Dockerfile
  updater/         Internal update agent: Dockerfile + update-agent.mjs
packages/
  cli/             mdocs command line client (build locally)
docs/
  API.md           authoritative HTTP + WebSocket API contract
  ARCHITECTURE.md  components, data model, collaboration, security, deployment
  STRUCTURE.md     directory map and the rule for where a new file belongs
  DEVELOPMENT.md   local setup, conventions, migrations, debugging
  DEPLOYMENT.md    compose, TLS, updates, backup/restore, upgrades, observability
  SECURITY.md      authentication, ACL, uploads, rate limits, hardening
scripts/
  deploy/          backup.sh, restore.sh, update.sh — host-side operations
  release/         publish-images.sh — build/push the release images
  verify/          verify-pdf.mjs, verify-blocks.mjs, verify-trash.mjs — real-browser checks
release/
  latest.json      committed release manifest served to the update agent
Caddyfile          reverse proxy and TLS for the compose stack
docker-compose.yml postgres, api, updater, web, caddy
```

## Backups and restore

```sh
./scripts/deploy/backup.sh                           # pg_dump + uploads archive into ./backups
./scripts/deploy/restore.sh backups/<dump>.sql [uploads.tar.gz]
```

The scripts wrap the documented commands; both are POSIX `sh` and safe to call
from cron. Without them:

```sh
docker compose exec -T postgres sh -c 'pg_dump --clean --if-exists -U "$POSTGRES_USER" "$POSTGRES_DB"' > marvelous-docs.sql
docker compose cp api:/data/uploads ./uploads-backup
```

Restore while the application is stopped, then start it again and verify
`/healthz`. Keep copies off the server and test a restore periodically. Never
commit `.env` or backup files - both are ignored by git.

## Documentation

- [docs/API.md](docs/API.md) - HTTP and WebSocket contract (authoritative)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) - components, data model, conflict model, extension points
- [docs/STRUCTURE.md](docs/STRUCTURE.md) - directory map and the rules for where a new file belongs
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) - prerequisites, scripts, conventions, migrations, debugging
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) - production, TLS, updates, backup, upgrades
- [docs/SECURITY.md](docs/SECURITY.md) - auth, roles, uploads, rate limiting, hardening
- [docs/ROADMAP.md](docs/ROADMAP.md) - known gaps, prioritised, with file-and-line evidence
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) - what a keystroke costs in a long document, and how it is measured
- [CONTRIBUTING.md](CONTRIBUTING.md) - workflow, commit style, checks
- [CHANGELOG.md](CHANGELOG.md) - release notes
- [packages/cli/README.md](packages/cli/README.md) - CLI reference

## License

Proprietary, all rights reserved unless the repository states otherwise.
