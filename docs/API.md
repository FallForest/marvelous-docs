# Marvelous Docs API

The HTTP API is versioned under `/api/v1`. Requests and responses use JSON unless noted. All timestamps are ISO-8601 strings in UTC; all identifiers are UUIDs.

## Conventions

- **Base URL**: `https://<host>/api/v1`. The Vite development proxy and the production nginx container forward `/api` to the API service.
- **Authentication**: `Authorization: Bearer <jwt>`. Tokens are issued by `POST /auth/login` or `POST /auth/accept-invite` and expire after 12 hours.
- **Content type**: send `Content-Type: application/json` for JSON bodies. Uploads use the raw file body with a supported `Content-Type`.
- **Optimistic concurrency**: `PUT /documents/:id` and version restore require `expectedVersion` and return `409 VERSION_CONFLICT` when the stored version moved on.
- **Errors**: every failure returns a JSON envelope; clients must branch on `error.code`, not on the message text.

```json
{ "error": { "code": "FORBIDDEN", "message": "You do not have permission for this operation." } }
```

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | Request body or query failed validation. |
| 400 | `INVALID_ID` | A path or request identifier is not a UUID. |
| 400 | `INVALID_CONTENT` | Tiptap JSON does not match the server editor schema, or content was sent to a folder. |
| 400 | `INVALID_PARENT` | The requested parent is not a folder, is the node itself, or is one of its descendants. |
| 404 | `NOT_A_DOCUMENT` | The operation requires a document but the id points at a folder. |
| 401 | `UNAUTHENTICATED` | Missing, invalid, or expired bearer token. |
| 401 | `INVALID_CREDENTIALS` | Wrong email or password. |
| 403 | `FORBIDDEN` | Authenticated but lacking the required document or workspace role. |
| 403 | `ADMIN_REQUIRED` | Workspace administrator role required. |
| 404 | `NOT_FOUND` | Document, folder, version, comment, or upload not found. |
| 404 | `INVITE_INVALID` | Invite token is unknown or expired. |
| 409 | `VERSION_CONFLICT` | `expectedVersion` does not match the current version. |
| 409 | `ACCOUNT_EXISTS` | The invite email already has an account. |
| 413 | `FILE_TOO_LARGE` | Upload exceeds 20 MB. |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Upload type is not allowed. |
| 429 | `RATE_LIMITED` | Too many failed login attempts; retry after the `Retry-After` header. |
| 503 | `DATABASE_UNAVAILABLE` | Health check could not reach PostgreSQL. |
| 503 | `UPDATER_UNAVAILABLE` | The update agent is not configured or unreachable. |

Document content is versioned Tiptap JSON:

```json
{ "schemaVersion": 1, "doc": { "type": "doc", "content": [{ "type": "paragraph" }] } }
```

The server schema matches the web editor: StarterKit (headings, lists, blockquote, code block, horizontal rule, hard break, bold, italic, strike, code), underline, link, text style, color, highlight, task lists, and tables. Content that the schema cannot represent is rejected with `400 INVALID_CONTENT`.

### Roles

Document access is the highest of:

- workspace `admin` → `owner` for every document in the workspace;
- explicit document ACL (`owner`, `editor`, `viewer`), which takes precedence over the default;
- default workspace access (`editor` when the document is not restricted and the user is a member).

Ranking: `viewer < editor < owner`. A restricted document is visible only to listed users and workspace admins. Folders have no content, comments, history, or collaboration endpoints; only folders can be a `parentId`.

## Authentication and workspace

### `POST /auth/login`

```json
{ "email": "admin@example.com", "password": "..." }
```

`200` → `{ "token": "<jwt>", "user": { "id", "email", "name", "role" } }`. Ten failed attempts per IP within 15 minutes trigger `429 RATE_LIMITED` with `Retry-After` seconds.

### `POST /auth/accept-invite`

```json
{ "inviteToken": "<one-time token>", "name": "Ada", "password": "at-least-12-chars" }
```

`200` → `{ "token": "<jwt>", "user": { ... } }`. Creates the account and workspace membership, then burns the invite.

### `GET /me`

`200` → `{ "user": { "id", "email", "name", "role" } }` for the active workspace.

### `GET /workspace/members`

`200` → `{ "members": [{ "id", "email", "name", "role" }] }`.

### `GET /workspace/stats`

`200` →

```json
{ "stats": { "documents": 12, "folders": 3, "members": 4, "openComments": 5, "trashed": 1, "versions": 42 } }
```

### `POST /invites`

Workspace administrators only.

```json
{ "email": "new@example.com", "role": "member" }
```

`201` → `{ "invite": { "id", "email", "role", "expiresAt", "token" } }`. The API returns the one-time token; delivery is up to the operator. Tokens expire after seven days.

## Documents

### `GET /documents`

Returns every document and folder visible to the caller, newest first.

`200` → `{ "documents": [Document] }`.

```ts
type Document = {
  id: string
  title: string
  titleMode: 'auto' | 'manual'
  kind: 'document' | 'folder'
  parentId: string | null
  content: { schemaVersion: 1; doc: Record<string, unknown> }
  version: number
  createdBy: string
  updatedBy: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
}
```

### `POST /documents`

```json
{
  "title": "Quarterly plan",
  "kind": "document",
  "parentId": null,
  "content": { "schemaVersion": 1, "doc": { "type": "doc", "content": [] } }
}
```

Provide either `content` or `templateId` (never both) for documents. Omitting `title` creates an automatically named document. An explicit title or template defaults to `titleMode: "manual"`; creation may explicitly request `titleMode: "auto"` to derive the name from content. `kind` defaults to `document`. Folders require a title, are always manual, and must not send `content` or `templateId`; the server stores an empty document so folder exports are deterministic. `201` → `{ "document": Document }`.

Native JSON supplied to create or update is checked against the editor schema.
A malformed document tree returns `400 INVALID_CONTENT` instead of being stored.
An empty top-level `doc` with `content: []` remains a valid blank document, including in HTML preview.

Automatic names use the first nonempty level-one heading, otherwise the first
nonempty prose/heading line, normalized and limited to 40 Unicode characters.
Code blocks, tables and images are ignored. With no usable text the name is
`未命名文档`. REST content saves and Yjs persistence apply the same rule while
holding the document row lock. An explicit title edit permanently switches to
manual naming; later content changes do not replace it. Existing documents,
Markdown imports and duplicates remain manual by default. All list, search and
detail responses include `titleMode` and the document's original `createdAt`.

### `POST /documents/import`

```json
{ "format": "markdown", "title": "Optional title", "parentId": null, "markdown": "# Heading\n\nBody" }
```

Converts Markdown (headings, paragraphs, emphasis, links, lists, task lists, blockquotes, fenced and indented code, tables, horizontal rules, images as link text) into Tiptap JSON and creates the document. When `title` is omitted the first level-one heading is used, falling back to `Imported document`. `markdown` is limited to 2 MB. `201` → `{ "document": Document }`.

### `GET /documents/:id`

Flushes pending collaboration state, records a `view` activity entry, and returns `200 { "document": Document }`.

### `GET /documents/:id/version`

`200 { "version": 3, "updatedAt": "..." }`. The number alone, for a client waiting
on its own write: the editor confirms a save by polling this instead of the full
document, which on a collaborative document would pull the whole body and flush the
room on every poll. It deliberately does **not** flush, so it observes what the room
actually persisted rather than forcing it.

### `PUT /documents/:id`

Editors and owners only.

```json
{ "title": "New title", "parentId": null, "content": { "schemaVersion": 1, "doc": {} }, "expectedVersion": 3 }
```

At least one of `title`, `parentId`, `content` is required. The previous state is appended to version history. Returns `200 { "document": Document }`, or `409 VERSION_CONFLICT`.

Supplying `title` locks `titleMode` to `manual`, including when the supplied
title equals the current automatic name. A content-only update preserves that
lock. `titleMode` cannot be changed back through this update endpoint.

Folders accept `title` and `parentId` (rename and move), reject `content` with `400 INVALID_CONTENT`, and cannot be moved into themselves or a descendant (`400 INVALID_PARENT`).

### `DELETE /documents/:id`

Owners only. Moves the document to the trash. Trashing a folder also trashes every descendant. `200 { "ok": true }`.

Before directly moving a document to trash, the server saves edits its collaboration room has already received.
If that save fails or is not ready in time, the document remains live and the server returns `503 SAVE_NOT_READY`.

A trashed row is kept for `TRASH_RETENTION_DAYS` (default 30) and then removed by
the retention sweep — on boot, every 15 minutes, and on demand via
`POST /documents/trash/sweep`. Nothing has to be cleaned up by hand.

### `POST /documents/:id/restore`

Restores a trashed document or folder. Allowed for document owners, editors, and workspace administrators. Restoring a folder also restores every descendant that is currently in the trash. `200 { "ok": true, "retentionDays": 30 }`. Untrashed nodes return `404`.

### `DELETE /documents/:id/permanent`

Permanently deletes a trashed document or folder subtree. Owners and workspace administrators only. `200 { "ok": true }`. Evicts any live collaboration room for the removed rows, so a stale tab cannot keep writing to them.

### `DELETE /documents/trash`

Empties the bin in one call. A workspace administrator removes everything; a
member removes only the rows they can see (unrestricted, or explicitly granted),
which is the same visibility rule the trash list uses. `200 { "ok": true, "removed": 12 }`;
emptying an already empty bin is `removed: 0`, not an error.

### `POST /documents/trash/sweep`

Workspace administrators only. Runs the retention sweep immediately and returns
`200 { "ok": true, "removed": 3, "retentionDays": 30 }`. The same sweep runs at
boot and every 15 minutes, so this exists only to see the effect of a changed
window without waiting.

### `POST /documents/:id/duplicate`

```json
{ "title": "Optional copy title", "parentId": null }
```

Copies the current document content, including edits already received by its collaboration room. The title defaults to `"<title> (copy)"` and the parent defaults to the source parent. Requires editor or owner access to the source. `201 { "document": Document }`. Folders cannot be duplicated (`400 NOT_A_DOCUMENT`).

### `PUT /documents/:id/favorite`

`{ "favorite": true }` → `200 { "favorite": true }`. Works for documents and folders.

### `GET /documents/search?q=...&scope=all|title|content&limit=20`

Full-text search over a PostgreSQL `tsvector` index (`simple` dictionary plus a
per-ideograph tokeniser, so Chinese, Japanese and Korean are searchable without
a segmenter and English is prefix-matched). `limit` is 1–100 (default 20). `200` →

```json
{
  "query": "季度",
  "mode": "fulltext",
  "results": [
    { "id": "...", "title": "...", "kind": "document", "parentId": null, "version": 4, "updatedAt": "...", "titleMatch": 1, "snippet": "..." }
  ]
}
```

Ranking is title match first, then relevance (`ts_rank`, with the title weighted
twice), then recency. `scope` narrows the match to the title or the body. A
query with nothing searchable left — punctuation, or only whitespace — returns
`200 { "results": [], "mode": "fulltext" }` rather than an error.

`snippet` is a plain-text excerpt centred on the first content match, built from
the indexed prose on the server, so no highlighting markup or JSON fragments leak
into the UI. Collapse whitespace before rendering.

### `GET /documents/trash`, `GET /documents/recent`, `GET /documents/favorites`

`200 { "documents": [Document] }`. Recent returns the 50 documents the caller opened most recently.

The trash response additionally carries `"retentionDays"`, and each row carries
`"expiresAt"` — the moment the sweep will remove it, derived from `deletedAt` so
the countdown in the UI and the sweep cannot disagree:

```json
{
  "retentionDays": 30,
  "documents": [
    { "id": "...", "title": "...", "deletedAt": "2026-11-01T09:00:00.000Z", "expiresAt": "2026-12-01T09:00:00.000Z" }
  ]
}
```

Only the trash response has these two fields; `recent` and `favorites` never
include a trashed row at all.

### `GET /documents/:id/export?format=markdown|html|json`

Viewer access. `200` →

```json
{ "documentId": "...", "format": "markdown", "filename": "quarterly-plan.md", "content": "# Quarterly plan\n" }
```

- `markdown` (default): CommonMark-flavoured output with ATX headings, `-` bullets, `1.` ordered lists, fenced code, pipe tables, and `[text](url)` links.
- `html`: a complete, escaped HTML document suitable for printing or pasting. Native merged table cells retain their row and column spans.
- `json`: pretty-printed Tiptap JSON as a string.

Markdown pipe tables do not represent merged cells or column widths. Use the
JSON format to preserve all native table structure, including column widths.

`filename` is a slug of the title plus `.md`, `.html`, or `.json`.

PDF is a client-side render of the `html` export, not a fourth server format: the
web client injects the exported article under a scoped stylesheet, rasterises it
at 2× and cuts the canvas into A4 pages (see `apps/web/src/lib/export/pdf.ts` and
`pdf-pages.ts`). A text PDF would need a bundled CJK font several megabytes wide
for this one menu item.

### `GET /documents/:id/activity?limit=20`

Viewer access. `limit` is 1–100. `200` →

```json
{ "activity": [{ "id": "...", "userId": "...", "userName": "Ada", "action": "view", "createdAt": "..." }] }
```

Actions: `view`, `edit`, `restore`.

### `GET|PUT /documents/:id/acl`

Owners only. GET → `{ "restricted": true, "permissions": [{ "userId", "email", "name", "role" }] }`. PUT with `{ "userId", "role": "owner"|"editor"|"viewer"|null, "restricted"?: boolean }`; `role: null` removes the explicit entry. Setting or removing a role turns on `restricted` unless `restricted` is supplied. Owners cannot remove their own owner role.

## Comments

- `GET /documents/:id/comments` → `{ "comments": [Comment] }`, oldest first; a deleted comment keeps its row with an empty `body` and a `deletedAt`.
- `POST /documents/:id/comments` with `{ "body", "anchor"?: Anchor | null, "parentId"?: uuid }` → `201 { "comment": Comment }`.
- `PATCH /documents/:id/comments/:commentId` with `{ "body"?: string, "status"?: "open"|"resolved" }` → `{ "comment": Comment }`. An author may edit their own body; only a root comment can be resolved, and any document editor may do that. A workspace administrator may not rewrite another author's words, and an edit against a deleted comment returns `404 COMMENT_NOT_FOUND`.
- `DELETE /documents/:id/comments/:commentId` → `{ "comment": Comment }`. Author only. The row is kept with `body: ""` and `deletedAt` set, so replies keep their thread, authors and order.

A reply's `parentId` names its **root** thread: a reply to a reply is attached to the discussion start, carries no anchor (the quote belongs to the thread), and is refused with `409 COMMENT_RESOLVED` when that discussion is resolved.

```ts
type Comment = {
  id: string; parentId: string | null; body: string; anchor: CommentAnchor | null
  status: 'open' | 'resolved'; deletedAt: string | null
  resolvedAt: string | null; resolvedBy: string | null
  createdAt: string; updatedAt: string; userId: string; userName: string
}

/** `relative` is a Yjs relative position pair, present once the editor is synced. */
type CommentAnchor = {
  from: number; to: number; text?: string; blockId?: string
  relative?: { from: RelativePosition; to: RelativePosition }
}
```

An anchor is a snapshot of the quoted range. A range that no longer exists is
reported as unavailable by the client rather than resolved to whatever text now
occupies those offsets; a legacy absolute anchor is accepted only when the text
at those offsets still matches.

## Share links

`POST /documents/:id/share-link` (owner) with `{ "permission": "viewer"|"commenter", "expiresInDays"?: integer 1–365 }` → `201 { "shareLink": { "id", "token", "permission", "expiresAt" } }`. `expiresInDays` omitted or `null` means no expiry; a value outside 1–365 is rejected with `INVALID_INPUT`, not clamped.

- `GET /documents/:id/share-link` (owner) → `{ "shareLinks": [{ "id", "permission", "expiresAt", "createdAt" }] }`. **No token**: links are stored as a SHA-256 digest, so the plaintext exists only in the creation response. To recover a lost copy, revoke and mint a new link.
- `DELETE /documents/:id/share-link/:linkId` (owner) → `{ "ok": true }`.
- `GET /shared/:token` — public, no session, `Cache-Control: no-store`, throttled to 120/min → `{ "document": { "id", "title", "titleMode", "content", "createdAt", "updatedAt", "permission" } }`; `404 SHARE_NOT_FOUND` when the token is unknown, expired, or the document is in the trash. `permission` is metadata for a client that might gate a future capability — the endpoint is read-only and there is no anonymous comment route.

## Versions

Every REST content update, version restore, and persisted collaboration edit appends the pre-change snapshot to history.

- `GET /documents/:id/versions` → `{ "versions": [{ "id", "version", "title", "content", "createdBy", "createdAt" }] }` (newest first).
- `GET /documents/:id/versions/:versionId` → `{ "version": { ... , "createdByName" } }`.
- `POST /documents/:id/versions/:versionId/restore` with `{ "expectedVersion" }` → `200 { "document": Document }`; `409 VERSION_CONFLICT` when the document moved on.

## Templates

### `GET /templates`

`200` → `{ "templates": [{ "id", "name", "description", "content" }] }`. Built-in IDs:

| ID | Purpose |
| --- | --- |
| `blank` | Empty document. |
| `meeting-notes` | Agenda, decisions, action items. |
| `weekly-report` | Weekly summary with metrics and risks. |
| `project-plan` | Goals, milestones, owners, risks. |
| `product-spec` | Problem, users, scope, success metrics. |
| `release-notes` | Highlights, fixes, upgrade notes. |

`POST /documents` accepts `templateId` instead of `content`.

## Uploads

- `PUT /uploads` — raw body, `Content-Type` one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `application/pdf`, or `application/octet-stream`; optional `X-File-Name`. Max 20 MB. `201` → `{ "file": { "id", "name", "mimeType", "size", "url", "uploadedBy" } }`.
- `GET /uploads/:filename` — anonymous read of an uploaded file (unguessable 32-hex prefix plus the sanitized name).

## AI assistant

The assistant is optional and disabled until the server has an OpenAI-compatible
endpoint configured. The browser supplies a mode, conversation, and optional
project or chat scope. The server supplies the model, base URL and key. The
image provider chooses its default size and response format unless the request
names an output size.

- `GET /ai/status` (authenticated) reports the **effective** chat and image configuration (a workspace override, otherwise the deployment environment), availability, allowed model names, tool capabilities, and conversation limits. Provider credentials and base URLs stay on the server.
- `POST /ai/suggestions` (authenticated, 12 requests per minute) generates up to four editable prompt suggestions using the selected chat model, or the workspace default if `model` is omitted. A model outside the configured list returns `400 INVALID_INPUT`. Optionally send `projectId` or `documentId` for an authorized scope. The provider receives the permitted project name or document title and available capabilities. The request sends no document contents, memories, conversation history, or instructions from settings. An unavailable provider or unusable response returns `{ "suggestions": [] }`. Each suggestion has `id`, `kind`, `title`, `prompt`, and `mode`. Search suggestions also have `webSearch: true`. Selecting a suggestion stages a draft in the composer. Regenerating the suggestions makes a new model request.
- `POST /ai/respond` (authenticated, 30 requests / 10 minutes per user) — body:
  ```json
  { "mode": "auto|chat|image", "messages": [{ "role": "user|assistant", "content": "..." }] }
  ```
  The last message must be from the user. Up to 24 messages, 8,000 characters each and 24,000 characters total. The response is `text/event-stream` with `Cache-Control: no-transform`, `X-Accel-Buffering: no`, keepalive comments, and events whose `event:` name is also the JSON `type`:
  - `status` — `{ "type": "status", "stage": "classifying|chatting|generating-image", "mode", "prompt"? }`; `generating-image` is emitted before the image request.
  - `delta` — `{ "type": "delta", "text": "..." }`.
  - `writing-draft` — `{ "type": "writing-draft" }` immediately before `done` for a completed writing answer. The visible draft body is carried by the usual `delta` events.
  - `memory-update` — `{ "type": "memory-update", "count": 1 }` reports saved preference changes to the active chat. It contains no memory text and is transient.
  - `image` — `{ "type": "image", "prompt": "...", "image": { "base64"? , "mimeType"?, "url"? }, "action": "generate" }`; `action` is derived from the source actually used: `edit` when a source image was supplied or chosen, `generate` for an independent image. URL results are HTTPS and are not fetched by the API server.
  - `image-preview` — `{ "type": "image-preview", "image": { "base64", "mimeType" }, "index" }`; emitted only when enabled by the deployment and only when the configured Image API supports `stream: true` with `partial_images`. Up to two frames are emitted, with `index` counting previews from `0`. A preview is transient: it is never stored, no asset exists for it, and only the final `image` event is saved.
  - `done` — `{ "type": "done", "finishReason": "stop|image" }`.
  - `error` — `{ "type": "error", "code": "...", "message": "..." }` with a generic client-safe message, never an upstream body.

  `chatId` and `projectId` are optional and mutually exclusive; sending both fails with `400 INVALID_INPUT`. `chatId` continues one existing durable conversation, while `projectId` scopes the first turn of a new conversation to one project the caller can access before a chat row exists. The server resolves access for both and an unknown or foreign id returns `404`; the client cannot name an owner or supply project instructions in this request. Project-scoped turns use the project's custom instructions. The project instructions are appended to the caller's image prompt, and only the provider sees that combined text. The `status` and `image` events keep the caller's own prompt, so chat history and shares store it. Both fields are rejected on `POST /ai/respond/temporary` and on rewrite requests; neither route accepts a durable chat or project scope through these fields.

  Image previews are off by default (`AI_IMAGE_PREVIEW_ENABLED=false`). Opting in adds no extra retry: a provider that rejects a streamed image request is not asked again without streaming.
- `auto` uses a short non-streaming classifier over recent messages. Explicit `chat` and `image` bypass it. An unavailable or ambiguous classification falls back to chat. With both chat and Responses tools configured, an ordinary conversation can also use automatic search for current public facts. The search provider receives only a short standalone public question. Project turns and requests carrying uploads, selected text, or workspace-document references continue to use explicit search. The `searching` event includes `searchKind: "automatic"` or `"manual"`, and citations arrive through the existing `sources` event. Chat history records the search kind and sources. The rewritten search question is ephemeral.
- In auto mode, `autoEditFileId` may match the sole current attachment in `fileIds` or `temporaryFiles`. When chat classification, image analysis, and image editing are configured, an eligible raster is classified as one of three outcomes: `EDIT` transforms the upload or uses it as an explicit visual reference, `IMAGE` generates an independent image only when the request is clearly unrelated to the upload, and `CHAT` answers by analysis or text. Ambiguous or unavailable classification falls through to image analysis. Omit the field for inherited attachments or web search.
- `imageContext` carries exactly one prior image. In auto mode, regular `POST /ai/respond` accepts an owned `{ assetId }` and temporary `POST /ai/respond/temporary` with `temporary: true` accepts inline `{ base64 }`. The temporary route also accepts the inline form in image mode to replay a confirmed edit directly. Use this field by itself, without uploaded files, search, an asset edit source, or a mask. The provider receives the reference for inspection or editing. Ordinary chat and independent generations omit it.
- Completed image edits can keep `imageEditReplay: { source, id, masked? }` in the author's transcript. The source is an owned image asset (`asset`), an owned uploaded file (`upload`), or a previous assistant message in the same transcript (`previous`). It lets regeneration replay the edit with its original input, prompt, and any recorded size. Exact masks remain in the current browser session. After a reload or when a mask is unavailable, redo the selection on the original image. Public snapshots and read-only views omit replay metadata.
- A writing draft on an assistant message can include `writingDraft.history`. It holds up to five snapshots in chronological order as `{ id, createdAt, title, content }`, where `createdAt` is a UTC ISO timestamp and `content` uses the document editor schema. The current draft body and previous revisions share the 240,000-character editor JSON budget. Only the chat author can read past draft versions. A temporary draft keeps them in memory until explicitly saved as a regular chat.
- Send `writingMode: true` with `mode: "chat"` to request a writing draft for one response. A compatible chat model may also mark a requested standalone draft in an ordinary conversation. Completed assistant text may save `presentation: "writing"` to keep the edit entry visible after reload.
- Optional input fields include `model` from the configured chat allowlist, `webSearch`, `fileIds`, `imageEditAssetId`, `persistImage`, `personalized`, and `temporary`. Web search streams a `searching` status and a `sources` event with citation offsets before completion.
- `replyQuote: { messageId, text }` attaches an excerpt from a previous assistant reply to an explicit `mode: "chat"` turn. This field works on the stored and temporary response routes, including text turns with web search. The trimmed excerpt must contain 1–3,600 UTF-16 code units. The provider receives the excerpt as a separate JSON reference, followed by the user's unchanged question. The message ID stays in the app and identifies the source for navigation. Image, auto, and rewrite requests reject this field with `400 INVALID_INPUT`.
- `documentIds` accepts up to four distinct workspace document UUIDs on a text turn with `mode: "chat"`. The server checks the caller's current document access and reads the latest document text, including changes in an active collaboration room. It adds up to 24,000 characters of document text as reference data separate from the user's message. If any requested document is unavailable, the request returns `404 AI_DOCUMENT_NOT_FOUND` before contacting the provider. Explicit references also work in temporary text chats. The request carries the IDs alone. The server does not copy the reference into the application conversation, project sources, or shared snapshots.
- A successful answer may emit `document-sources` before `done`, with `documents: [{ documentId, title, truncated, citationOffsets? }]` for documents whose available text was included in that turn. An ordinary Chat Completions answer can cite individual documents. The server resolves each citation against the documents included in the request, strips the model's reserved marker from the text stream, and returns up to six UTF-16 offsets per cited document. The client uses the offsets for links in the reply and retains the reference list when the provider supplies no citations or the reply uses Responses tools. This metadata is excluded from chat history and public snapshots. The user can explicitly include links when inserting the reply into a document or saving it as a new document. The links use each original document's access control.
- For localized edits, send `imageEditMask` with explicit `mode: "image"` and exactly one PNG/JPEG/WebP source: an owned `imageEditAssetId`, exactly one `fileIds` item for a regular upload, or one `temporaryFiles` item on the temporary route. The mask is a base64-encoded PNG under 4 MB at the source image's displayed dimensions, with transparent pixels marking the selected area. The mask is used only for the edit request.
- `imageSize` requests the dimensions of a generated or edited image. The only accepted values are `1024x1024`, `1024x1536`, and `1536x1024`. It requires explicit `mode: "image"`, for either generation or an edit, and is rejected for `auto` or `chat` so a text turn or classifier-chosen route cannot carry one. Omit it to leave the size to the provider's default. It sizes the returned image only: an uploaded or masked source is sent at its original dimensions and is never resized to match.
- `POST /ai/respond/temporary` (authenticated) answers a temporary chat turn with the same input fields and the same `text/event-stream` contract as `POST /ai/respond`, with `temporary: true` and inline attachments instead of stored file IDs:
  ```json
  { "mode": "auto|chat|image", "messages": [], "temporary": true, "temporaryFiles": [{ "id": "uuid", "name": "...", "base64": "..." }] }
  ```
  Up to four `temporaryFiles`, 8 MiB each and 16 MiB per turn. These attachments cannot be mixed with owned `fileIds` or an `imageEditAssetId`, and nothing is written to local storage; the bytes exist only for the request. In place of those inline files the turn may instead carry the single `imageContext` image, with up to 15 MiB of decoded image data. This route rejects `chatId` and `projectId`; a temporary turn cannot be attached to a durable chat or a project.

### AI projects

Projects group conversations under one name and a set of standing instructions.
A project belongs to one workspace. The creator owns it and may share it with
other current members of that workspace.

Access comes from `ai_project_access`, keyed by the exact workspace and user.
Workspace administrators have no bypass. A project that is unknown, belongs to
another workspace, or is not shared with the caller returns the same
`404 PROJECT_NOT_FOUND`, so its existence is not observable.

```ts
type Project = {
  id: string
  name: string
  instructions: string
  memoryMode: 'off' | 'project-only' | 'default'
  isShared: boolean
  role: 'owner' | 'edit' | 'chat'
  updatedAt: string
  pinnedAt?: string | null
}
```

`role` is the caller's role on that project. `isShared` is false until the first
successful invitation. A shared project always has
`memoryMode: "project-only"`.

- `GET /ai/projects` lists every project the caller can access, owned or shared. There is no pagination. Each project includes the caller's `pinnedAt` as an ISO timestamp or `null`. Mutation responses may omit this preference.
- `PUT /ai/projects/:id/pin` accepts `{ "pinned": boolean }` and returns `{ "pinnedAt": string | null }`. Anyone with current access may set their own pin. The first pin timestamp survives repeated pin requests, and the project's `updatedAt` stays unchanged. Inaccessible and unknown projects return `404 PROJECT_NOT_FOUND`.
- `POST /ai/projects` creates a project from `{ "name": "...", "instructions": "...", "memoryMode": "..." }` and returns it with `isShared: false` and `role: "owner"`. `name` is required and limited to 80 characters. `instructions` is required, may be the empty string, and is limited to 4,000 characters. `memoryMode` is optional and accepts `off`, `project-only`, or `default`, defaulting to `project-only`. A blank name, a name over 80 characters, or instructions over 4,000 characters fails with `400 INVALID_INPUT`.
- `PUT /ai/projects/:id` updates the project and returns it with a refreshed `updatedAt`. The owner may change `name`, `instructions`, and `memoryMode`. An `edit` member may change `instructions` only, and any `memoryMode` it sends is ignored. A `chat` member gets `403 FORBIDDEN`. The body is strict and requires `name` and `instructions` under the same limits. On a shared project, an owner request that names a `memoryMode` other than `project-only` fails with `400 INVALID_MEMORY_MODE`. `id` and `updatedAt` are server-assigned and are not writable fields.
- `DELETE /ai/projects/:id` deletes a project the caller owns, including a shared project, and every conversation assigned to it. Another member gets `404 PROJECT_NOT_FOUND`. This is the only project operation that removes conversations. Renaming a project or changing its instructions does not. Move conversations out first with `PUT /ai/chats/:id/project` when they must be kept.

#### Project sharing

A project starts private to its owner. The first successful invitation sets
`isShared` and `memoryMode` to `project-only` in the same transaction. Later
invitations leave both values alone. There is no unshare route, so a project
that has been shared stays shared, and its memory stays `project-only`, even
after every member leaves.

| Role | May do |
| --- | --- |
| `owner` | Read the project and every ongoing chat in it. Create chats. Change name, instructions, and memory. Invite members, change their roles, and remove them. Add and remove project sources. Delete the project. |
| `edit` | Read the project and every ongoing chat in it. Create chats. Change instructions. Invite members with `chat` or `edit`. Add and remove project sources. Cannot rename the project, change memory, change an existing member's role, remove another member, or delete the project. |
| `chat` | Read the project, every ongoing chat in it, and the source list. Download source attachments. Create their own chats. Leave the project. Cannot change the project, its sources, its members, or another member's chat. |

Writes to a chat stay with its author. The author of a chat may rename it
through `PUT /ai/chats/:id`, pin it, move it, archive it, delete it, and create a
snapshot share. Another member cannot edit that chat.

```ts
type ProjectMember = {
  id: string
  name: string
  email: string
  role: 'owner' | 'edit' | 'chat'
  isSelf: boolean
}
```

##### `GET /ai/projects/:projectId/members`

Any current member may read the list. `200` → `{ "members": [ProjectMember] }`,
owner first, then `edit` and `chat` members. An unknown or foreign project
returns `404 PROJECT_NOT_FOUND`.

##### `PUT /ai/projects/:projectId/members/:userId`

The body is strict and accepts only `{ "role": "chat" | "edit" }`. `200` →
`{ "member": ProjectMember }`.

- An `owner` or an `edit` member may invite a current workspace member. The owner may also change an existing member's role. An `edit` member may repeat an existing identical role but cannot promote or demote, which returns `403 FORBIDDEN`.
- Inviting the owner or yourself fails with `400 INVALID_MEMBER`. A user who is not a member of this workspace returns `404 MEMBER_NOT_FOUND`.
- A `chat` member gets `403 FORBIDDEN`. An unknown or foreign project returns `404 PROJECT_NOT_FOUND`.

##### `DELETE /ai/projects/:projectId/members/:userId`

The owner may remove any member. Every other member may remove only themselves,
which leaves the project. `204` with an empty body.

- A non-owner removing somebody else gets `403 FORBIDDEN`.
- Removing the owner or a user who is not a member returns `404 MEMBER_NOT_FOUND`.
- An unknown or foreign project returns `404 PROJECT_NOT_FOUND`.

Invitations reach current members of the same workspace only. No email is sent
and no public project link exists. A member row disappears when that user leaves
the workspace.

A chat that belongs to a shared project cannot become an anonymous public
snapshot. `POST /ai/chats/:id/shares` returns `409 PROJECT_SHARED`. A snapshot
link created earlier stops resolving while its chat stays in a shared project.
`GET /shared/ai/:token` returns `404 SHARE_NOT_FOUND`, and its image route
returns `404 ASSET_NOT_FOUND`.

#### Project memory

`memoryMode` controls which prior context an eligible text response may use:

| Mode | Recall |
| --- | --- |
| `off` | Uses the current conversation, project instructions, and project sources. No cross-conversation project summary or excerpts are used. |
| `project-only` | Uses an automatically generated summary and relevant excerpts from eligible conversations in the same project. It does not use account-only conversations or account memories. |
| `default` | A private project uses the same project summary and excerpts, and can also use saved account memories and eligible account conversation history, subject to the user's personalization settings. |

On an eligible text request, the server uses the workspace's default chat model to summarize a bounded set of recent user statements from other authorized conversations in the same project. Each note carries a matching source excerpt. In shared projects, eligible conversations can come from any member of that project. Changes to the eligible source set refresh the summary on a later request, including edits, moves, archiving, and deletions. The server caches the derived summary in process memory and sends it as reference data alongside keyword-selected excerpts. If summarization fails, the answer continues with the available excerpts.

Each statement is ordered by when its text exchange completed. Renaming a conversation or adding an unrelated exchange to it leaves earlier statements at their original positions in that chronology. Exchanges saved before the timeline migration use the conversation creation time and their order within that conversation.

Cross-conversation recall requires `personalized: true` for the turn and both the account's saved-memory and history-reference settings to be enabled. Relevant excerpts keep their user and assistant roles and are labelled by conversation title in a separate data reference turn. The stored conversation keeps the caller's original prompt. Rewrites, classification, image generation, and temporary chats do not receive project recall.

An explicit request to resume the previous conversation without naming a topic can draw on one recent completed text exchange. A private project with default memory uses its own latest eligible exchange when available, and may fall back to eligible account history otherwise.

Projects that predate the setting keep the behaviour they had: the migration fills `memory_mode` with `off`, so nothing is recalled until the owner chooses a mode. A project created without `memoryMode` starts as `project-only`. A shared project is always `project-only` and cannot select `default` or `off`.

#### Project sources

A project can hold up to 20 **project sources** — data-only attachments the assistant may reference. A source is stored data, never a URL: no response in this section contains one, and a source cannot name external content. Every route resolves both the project and the source for the bearer token; an unknown or foreign id returns `404`, exactly as for the project itself.

Any current member may list the sources and download a stored attachment. Adding or removing a source requires `owner` or `edit`. A `chat` member that tries to add gets `403 FORBIDDEN`. The remove route matches no row for a `chat` member and returns `404 SOURCE_NOT_FOUND`.

```ts
type ProjectSourceInput =
  | { kind: 'file'; name: string; base64: string }
  | { kind: 'text'; name: string; text: string }
  | { kind: 'reply'; chatId: string; messageId: string }
  | { kind: 'document'; documentId: string }

type ProjectSource = {
  id: string
  name: string
  kind: 'file' | 'text' | 'reply' | 'document'
  documentId?: string
  mimeType: string
  size: number
  createdAt: string
}
```

The POST body is one strict discriminated object; an unknown field, a missing field for the chosen `kind`, or an unrecognized `kind` fails with `400 INVALID_INPUT` rather than being ignored.

- `file` uploads one attachment. `base64` is the raw file body, `name` keeps its display name and extension, and the server derives `mimeType` from the name. One file is limited to 8 MiB.
- `text` stores pasted UTF-8 content, limited to 24,000 characters.
- `reply` snapshots the text of one message. `chatId` and `messageId` must name a message in a conversation assigned to **this** project; an unassigned chat, a chat in another project, or an unknown message returns `404`. The snapshot is taken when the source is added and never changes afterwards, so later edits to the conversation do not alter it. Repeating the same `chatId` + `messageId` returns the existing source with `200` instead of creating a duplicate, which makes a retry after a dropped response safe.
- `document` copies up to 24,000 characters of body text from a workspace document the caller can read. The document guard applies to the original, and the saved snapshot follows the project's access rules. Re-adding the same document updates the existing copy. The snapshot persists through edits to or deletion of the original. The source's `documentId` identifies the original for navigation, where document access is checked again.

A project accepts at most 20 sources and 64 MiB in total. Exceeding either project limit returns `409 SOURCE_QUOTA_EXCEEDED`. An individual file over 8 MiB or pasted text over 24,000 characters returns `400 INVALID_INPUT`.

##### `GET /ai/projects/:projectId/sources`

`200` → `{ "sources": [ProjectSource] }`, newest first. Metadata only; bytes come from the attachment route below.

##### `POST /ai/projects/:projectId/sources`

`201` → `{ "source": ProjectSource }`. A duplicate `reply` or a refreshed `document` returns `200` with the same source ID. For a document snapshot, the existing `403 FORBIDDEN` and `404` document guard errors also apply. A document without text returns `404 DOCUMENT_NOT_FOUND`.

##### `GET /ai/projects/:projectId/sources/:sourceId`

This route streams the raw bytes as an attachment. `text`, `reply`, and `document` sources are served as `text/plain; charset=utf-8`. A `file` source is served with its stored `mimeType` and `Content-Disposition: attachment`, so the browser downloads it under its original name. Any current project member, including a `chat` member, may download it.

##### `DELETE /ai/projects/:projectId/sources/:sourceId`

Removes the source and frees its bytes against the project budget. `owner` or
`edit` only. A `chat` member gets `404 SOURCE_NOT_FOUND`. `200` → `{ "ok": true }`.

Text, reply, and document sources are sent to the model as text. Sending a binary `file` source requires the configured Responses model (`AI_RESPONSES_MODEL`); without it the source can still be stored, listed, previewed and downloaded, but it is not attached to a turn. For each turn the server ranks the project's sources and sends only a bounded selection, always from the same project: material from another project is never visible to the model or the caller. The model may refer to a source by name; it does not always cite or link it.

### Conversation history and files

- `GET /ai/chats/search?q=<phrase>` searches across the caller's authorized conversations and returns at most 30 recent hits. Matching is case-insensitive literal phrase matching against titles and current message content; `match` is `null` for title-only matches and recent-chat suggestions. A blank or omitted `q` returns recent ongoing conversations. A nonblank query also searches the caller's archived conversations, including archived project chats they authored after losing project access. Shared ongoing project chats require current project access; project names are omitted when the caller no longer has access. The response is `{ "hits": [{ "id", "title", "archived", "updatedAt", "projectId", "projectName", "match": { "messageId", "before", "text", "after" } }] }`.
- `GET /ai/chats?q=&archived=false&projectId=<uuid>` lists one conversation scope for the caller. Omit `projectId` for unassigned conversations. Use an accessible project ID for conversations in that project. Unknown and inaccessible project IDs return `200` with an empty `chats` list. Chat creation, project moves, and AI turns return `404` when the requested project is unavailable. For the caller's chats, `pinnedAt` is an ISO timestamp or `null`. It is `null` when reading another author's chat. Ongoing chats put the caller's newest pins first, followed by recent chats. Archived chats sort by recency. `q` matches titles and message content within the selected scope.
- `GET /ai/chats?pinned=true` returns the caller's 100 newest ongoing pinned conversations across unassigned chats and all projects they can access. The response uses the same `{ "chats": [...] }` shape as the scoped history list. Pin timestamps belong to the caller.
- `POST /ai/chats` creates a conversation with `title`, `mode`, `messages`, and `versions`, plus an optional `projectId` that assigns it to an owned project at creation; omit `projectId` to create an unassigned conversation, and a foreign or unknown project returns `404`. This create-time assignment is separate from autosave: `PUT /ai/chats/:id` accepts the same fields plus `archived` and the current `version`, but it never changes project membership. A version conflict returns `409`. `GET /ai/chats/:id` loads the conversation.
- `PUT /ai/chats/:id/pin` (authenticated, owner only) with `{ "pinned": boolean }` pins (`true`) or unpins (`false`) one conversation and returns `{ "pinnedAt" }`, the ISO timestamp or `null`. It writes only the pin: the transcript, `version`, and last-edited time are untouched, so a pin never collides with a pending write. Repeating either value is idempotent — pinning again keeps the original timestamp — and an unknown or foreign chat returns `404 CHAT_NOT_FOUND`.
- `PUT /ai/chats/:id/project` (authenticated, owner only) with `{ "projectId": "uuid" }` moves one conversation into an owned project, and with `{ "projectId": null }` returns it to the unassigned list. The server resolves both the conversation and the project for the caller; an unknown or foreign chat or project returns `404`. The move writes membership only: it preserves the conversation's `version`, pin state (`pinnedAt`), and all timestamps, so it cannot collide with autosave or a pending pin.
- `POST /ai/chats/import-temporary` (authenticated) saves a temporary chat with its temporary files and its generated images in one step. Body:
  ```json
  { "id": "uuid", "chat": { "title": "...", "mode": "auto|chat|image", "messages": [], "versions": [] }, "files": [{ "id": "uuid", "name": "...", "base64": "..." }], "images": [{ "key": "uuid", "base64": "..." }] }
  ```
  `files` is optional and `images` may be empty when `files` are present. Each `images[].key` is the opaque per-request placeholder `assetId` that the temporary conversation used for that image, so the client can map it to the stored asset after the import. Each `files[].id` is the placeholder carried in `message.files[].id`; the import maps it to the canonical stored metadata in the same transaction, so placeholders never survive the import. The aggregate file budget is 32 MiB. The first write returns `201`; a retry for the same owner (same `id`) returns `200` with the already stored conversation instead of creating a second copy. The conversation and its images are stored atomically: either everything is persisted or nothing is.
- `DELETE /ai/chats/:id` deletes the conversation. Generated assets can be referenced by other branches and have separate ownership. `GET /ai/chats/assets/:assetId` resolves a generated image for its owner; add `?thumbnail=1` to receive at most 320 px WebP rendered from the owned raster bytes.
- `GET /ai/chats/images` (authenticated, optional `cursor` naming an owned asset UUID) returns metadata only — no bytes — for the 12 newest unique images from the caller's current saved assistant messages, archived conversations included. Add `hidden=true` to list the tiles the caller hid instead of the visible ones; the cursor still resolves against the asset row.
- `PUT /ai/chats/images/:id/visibility` (authenticated) with `{ "hidden": boolean }` hides (`true`) or restores (`false`) one owned image in the gallery only. It changes no bytes, transcript, or version: chats keep rendering the image and `GET /ai/chats/assets/:id` still serves the original. Repeating either value is idempotent; an unknown or foreign asset returns `404 ASSET_NOT_FOUND`.
- `POST /ai/files` uploads a private file as `{name, base64}` and returns its metadata and ID. `GET /ai/files/:id` downloads it. The per-file limit is 8 MiB and a model request can use up to four files within a combined 16 MiB.
- `GET /ai/files` lists the authenticated account's previously uploaded files in the current workspace. Use `query` for a literal case-insensitive substring of the filename and `cursor` for the next page. The response is private, uses `Cache-Control: no-store`, and returns `{ files: [{ id, name, mimeType, size, createdAt }], nextCursor }`. Results are ordered newest first with a stable ID tie-break. A caller can send an existing file ID in an ordinary response request. Temporary uploads remain in memory until the user saves the conversation.

### Optional account and public endpoints

- `GET /ai/personality` loads custom instructions, saved memories, `memoryEnabled`, `historyEnabled`, and `autoMemoryEnabled`. `PUT /ai/personality` accepts `{ instructions, memoryEnabled, historyEnabled?, autoMemoryEnabled? }`. History reference and automatic preferences both default off. Omitting either field retains its saved choice while `memoryEnabled` stays on. Turning off saved memories turns both features off. `POST /ai/personality/memories` adds a fact and `DELETE /ai/personality/memories/:id` removes it.
- A newly sent ordinary text turn can request automatic preference extraction with `captureMemory: true` and `personalized: true` when both saved memory and automatic preferences are enabled. The extraction model receives only the latest eligible user statement. It returns original wording from an explicit long-term preference. A newer preference of the same category updates its automatic row. Manual rows occupy the same quota and keep their own content. Automatic rows additionally carry `kind: "automatic"` and `updatedAt`. Project, archived and temporary chats, rewrite requests and turns using other tools or referencing documents are outside this extraction scope. An extraction or save failure leaves the text answer available.
- `POST /ai/personality/memory-command` handles an explicit `{ kind, text, chatId?, projectId?, temporary? }` from the composer. The `kind` is `remember` or `forget`, and `text` is limited to 300 characters. Remember requires saved memory to be enabled and deduplicates exact text. Forget removes exact matches from the caller's saved memories, including while the account toggle is off. Use at most one context id. Temporary chats, archived chats and projects with isolated memory return `{ outcome: "scope-unavailable" }`. Success and other handled outcomes use `{ outcome }`: `saved`, `already-saved`, `forgotten`, `not-found`, `disabled`, or `limit`. Missing or inaccessible supplied ids return 404. The command runs without calling the model or adding the submitted text to the transcript.
- Account history reference uses a bounded selection from the caller's own ongoing private chats in the current workspace. Unassigned chats and chats in private projects with default memory are eligible. Shared projects and projects using `project-only` or `off` are excluded. In a private default project, same-project recall takes precedence and those chats are excluded from the account selection for that turn. Account history reference applies to opted-in ordinary text responses outside projects and in private default projects. Temporary chats, rewrites, classification, and image generation do not receive it.
- `GET /ai/chats/:id/shares` lists snapshot shares. `POST` on that path returns a token for a new snapshot. `DELETE /ai/chats/:id/shares/:shareId` revokes it. Public `GET /shared/ai/:token` reads the fixed snapshot.
- A saved user text message can carry `replyQuote: { messageId, text }` alongside its question. The same form is available in conversation versions. Public share snapshots expose the selected excerpt as `replyQuote: { text }`.
- `GET /ai/chat-shares` lists links created by the authenticated caller in the current workspace, newest first. `limit` defaults to 25 and accepts 1 through 50. Use the opaque `cursor` from the prior page to continue. The response is `{ "shares": [{ "id", "chatId", "title", "createdAt" }], "nextCursor" }`. `title` is the title captured at sharing time. The response contains link metadata only.
- `DELETE /ai/chat-shares` revokes every AI chat share link created by the authenticated caller in the current workspace and returns `{ "revoked": number }`. The original conversations are preserved. For one link, use `DELETE /ai/chats/:id/shares/:shareId`.
- `GET /ai/voice/status` reports Realtime configuration. `POST /ai/voice/connect` accepts a WebRTC offer as `{sdp}` and returns the provider answer.

## System

- `GET /healthz` — `{ "status": "ok" } ` or `503 DATABASE_UNAVAILABLE`.
- `GET /system/version` — `{ "version": "0.1.80" }`.
- `GET /system/metrics` (workspace administrator) — operational counters: `{ "version", "uptimeSeconds", "workspace": { documents, versions, trashed, members }, "collaboration": { rooms, clients, dirtyRooms, roomsAwaitingProjection, queuedDocumentOperations, scheduledHistoryCheckpoints }, "database": { total, idle, waiting }, "migrations": [{ filename, applied_at }] }`. JSON rather than a Prometheus exposition, because the documented deployment is one compose stack and the operator reads this with `curl`.
- `GET /system/update-check` (authenticated) — `{ "currentVersion", "latestVersion", "updateAvailable", "manifest" }`.
- `POST /system/update` (workspace administrator) — starts the update agent; `202`.
- `GET /system/update-status` (workspace administrator) — `{ "update": { "status", "startedAt", "finishedAt", "output", "error" } }`.

### 模型设置 (workspace AI providers)

These endpoints are the admin-only settings surface behind **设置 → 模型设置**.
They let one workspace point chat and image at their own OpenAI-compatible
providers without changing the deployment environment. All three require a
workspace administrator, return `Cache-Control: no-store`, and answer with the
same safe snapshot. Reads are limited to 60 calls per minute per caller and
writes to 12.

- `GET /system/ai-providers` → `{ "writable", "chat", "image" }`.
- `POST /system/ai-providers/:kind/models` takes `{ "baseUrl", "apiKey"? }`
  and returns `{ "baseUrl", "models" }`. It reads the upstream model list
  without saving the draft. With a draft key and a bare HTTPS origin, it tries
  `/v1/models` first and returns the base URL that succeeded. To reuse a saved
  key, omit `apiKey` and supply the exact normalized URL for that workspace
  and provider kind. Discovery allows six requests per minute per caller.
- `PUT /system/ai-providers/:kind` — replace one surface; `kind` is `chat` or
  `image` (anything else is `400 INVALID_INPUT`). Body:
  ```json
  { "baseUrl": "https://api.example.com/v1", "model": "gpt-5-mini", "apiKey": "YOUR_API_KEY", "responsesModel": "gpt-5-mini" }
  ```
  `baseUrl` and `model` are required and trimmed. `apiKey` is optional and
  write-only and accepts up to 4096 printable ASCII characters. `responsesModel` is
  accepted for `chat` only; `imageEditEnabled` is accepted for `image` only. The
  body is strict: an unknown field or a field belonging to the other kind is
  rejected rather than ignored.
- `DELETE /system/ai-providers/:kind` → the new snapshot after that surface
  returns to the deployment configuration.

Snapshot shape:

```json
{
  "writable": true,
  "chat": { "source": "workspace", "baseUrl": "https://api.example.com/v1", "model": "gpt-5-mini", "hasKey": true, "responsesModel": "" },
  "image": { "source": "environment", "baseUrl": "https://api.example.com/v1", "model": "gpt-image-1", "hasKey": true, "imageEditEnabled": false }
}
```

`source` is `workspace` when a row saved through these endpoints applies,
`environment` when the deployment value applies, and `none` when nothing is
configured. The API key is never returned: `hasKey` is the only fact exposed
about the secret.

#### Effective precedence and independent capabilities

Each kind resolves on its own, so changing chat never changes image and the
reverse is also true.

1. A workspace row saved for that kind wins.
2. Otherwise the deployment environment applies.
3. Image has one extra fallback: when `AI_IMAGE_API_BASE_URL` /
   `AI_IMAGE_API_KEY` are absent, it uses the **original environment chat pair**
   (`AI_API_BASE_URL` / `AI_API_KEY`). That fallback is computed from the
   deployment values before any workspace override, so a workspace-managed chat
   never becomes the image transport. A workspace-managed image row uses its own
   URL and key and does not inherit the managed chat at all.
4. A managed chat reports only its own model name; it does not inherit the
   deployment's `AI_CHAT_MODELS` picker entries. It also drops
   `AI_RESPONSES_MODEL` unless the save supplied a `responsesModel`, so tools do
   not silently stay pointed at an unrelated model.
5. A managed image carries its own `imageEditEnabled` flag; the deployment's
   preview and voice settings are unchanged.

`GET /ai/status` and `POST /system/ai-check` both read this same effective
snapshot. An administrator who saves a provider can therefore see and probe the
new upstream immediately, and a member sees the resulting model names without
seeing a URL or key.

#### Address and redirect rules

A workspace-saved `baseUrl` must be a **public HTTPS** address. The server
rejects an HTTP URL, an IP literal, `localhost`, a single-label host, and names
ending in `.local` / `.localhost`, as well as embedded credentials, a query, or a
fragment. The address is normalized by trimming its trailing slashes before it
is stored or compared, so `https://api.example.com/v1/` and
`https://api.example.com/v1` are the same provider.

The managed transport resolves the provider name at connect time, pins the
connection to an address classified as globally routable, and refuses loopback,
private, link-local, metadata, multicast, and reserved ranges. Redirects are
refused rather than followed. Deployment environment URLs are chosen by the
operator and may still point at a private or self-hosted provider; only the
workspace-managed path applies the public-address rule.

#### Keys, replacement, and JWT rotation

A key is required on the first save for a kind, whenever the normalized
`baseUrl` changes, and whenever the stored envelope can no longer be decrypted.
Omitting `apiKey` is allowed only when a workspace row already exists for the
same normalized URL and its stored key is usable; otherwise the request fails
with `400 AI_PROVIDER_KEY_REQUIRED`. Sending a key always replaces the stored
one. A failed save leaves the previous row untouched.

Stored keys are encrypted with AES-256-GCM under a key derived from
`JWT_SECRET` with HKDF-SHA256, and the authenticated data binds the ciphertext
to the workspace id, kind, and normalized `baseUrl`. The raw key is never
logged or written, and only `hasKey` appears in a response. Because the
encryption key is tied to `JWT_SECRET`, changing or rotating that secret makes
existing envelopes unreadable: the snapshot reports `hasKey: false`, the
managed upstream fails closed instead of falling back to environment secrets,
and an administrator must save each provider's key again. Restoring the old
`JWT_SECRET` also restores the envelopes.

If the process cannot derive a usable encryption key (a missing or too-short
`JWT_SECRET`, or the built-in development sentinel), `GET` still returns a
snapshot with `writable: false`, while `PUT` and `DELETE` answer
`503 AI_PROVIDER_STORAGE_UNAVAILABLE` and change nothing.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | Wrong kind or body shape, a non-public/HTTP URL, or an oversized field. |
| 400 | `AI_PROVIDER_KEY_REQUIRED` | A first save, a changed URL, or an unusable stored key needs a replacement `apiKey`. |
| 401 | `UNAUTHENTICATED` | Missing, invalid, or expired bearer token. |
| 403 | `ADMIN_REQUIRED` | The caller is not a workspace administrator. |
| 429 | `RATE_LIMITED` | The read or write limit for this surface was exceeded. |
| 503 | `AI_PROVIDER_STORAGE_UNAVAILABLE` | The server has no usable key-encryption secret; writes are disabled. |

### `POST /system/ai-check`

Workspace administrators (`admin`) only. This is the live counterpart to `GET /ai/status`:
that endpoint reads configuration, while this one proves the configured upstream answers.
Both use the **effective** configuration for the caller's workspace: a provider saved
through [模型设置](#模型设置-workspace-ai-providers) replaces the deployment
environment for that kind, including the image fallback rule described there.
The full path is `POST /api/v1/system/ai-check`. The route sets `Cache-Control: no-store`
and persists nothing.

```json
{ "target": "chat", "model": "gpt-5-mini" }
```

`target` is `"chat"` (the default) or `"image"`. `model` is optional. The accepted body is
`{ "target"?: "chat"|"image", "model"?: string }`. The body is strict, so an unknown field
is rejected rather than ignored, and no request field can name a base URL, credential,
prompt, or transport option: those always come from server configuration.

- **`chat`** sends one fixed, short, live streaming completion (`Reply with OK.`, with no
  caller conversation and at most 128 output characters) through the configured Chat
  Completions endpoint. Success requires a clean `stop` or `end_turn` finish. An omitted
  `model` uses the workspace's effective default chat model. A supplied model must be in
  the effective allowlist. The response names the model that answered.
- **`image`** generates no image. It issues a server-authenticated `GET` to the configured
  effective image upstream's `/models` endpoint to confirm the configured image model id
  is present. It
  never calls the generation or edit endpoints and stores no image bytes. An omitted
  `model` checks the configured image model; a supplied one must equal that id exactly.
- The deadline is 20 seconds, shortened by `AI_TIMEOUT_MS` when that is lower. A disconnected
  caller also aborts the upstream request.
- The route is limited to 8 calls per 60 seconds per caller, keyed by the authenticated user
  id rather than the IP address. A local throttle returns `429 RATE_LIMITED` with
  `Retry-After`.

`200` →

```json
{ "ok": true, "target": "chat", "model": "gpt-5-mini", "latencyMs": 812 }
```

Failures use the standard error envelope with a client-safe message. Provider credentials,
base URLs, prompts, upstream text, response bodies, and image URLs never appear in the
response or the log.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_INPUT` | Wrong target or body shape, an unknown field, or an empty or over-200-character `model`. |
| 400 | `AI_MODEL_NOT_ALLOWED` | The model is outside the deployment allowlist, or is not the exact configured image id. |
| 401 | `UNAUTHENTICATED` | Missing, invalid, or expired bearer token. |
| 403 | `ADMIN_REQUIRED` | The caller is not a workspace administrator. |
| 429 | `RATE_LIMITED` | The per-caller diagnostic limit was exceeded; honor `Retry-After`. |
| 429 | `AI_RATE_LIMITED` | The provider rate-limited the probe. |
| 502 | `AI_UPSTREAM_AUTH` | The provider rejected the server's credentials. |
| 502 | `AI_UPSTREAM_ERROR` | The provider failed or could not be reached. |
| 502 | `AI_INVALID_RESPONSE` | The provider answer was not the expected JSON or stream shape. |
| 502 | `AI_TRUNCATED` | The chat completion ended without a clean finish. |
| 502 | `AI_OUTPUT_TOO_LARGE` | The probe response exceeded the bounded read or completion limit. |
| 502 | `AI_MODEL_NOT_LISTED` | The configured image model id was absent from the provider's `/models` list. |
| 503 | `AI_UNAVAILABLE` | Chat is not configured. |
| 503 | `AI_IMAGE_UNAVAILABLE` | Image generation is not configured. |
| 504 | `AI_TIMEOUT` | The probe exceeded its deadline. |

## Collaboration WebSocket

The API process also listens on `COLLAB_PORT` (default `1234`) for y-websocket v2 clients:

```
wss://<host>/collab/<documentId>?token=<jwt>
```

Non-browser clients may send `Authorization: Bearer <jwt>` instead. The room name must be the document UUID. The document is loaded from its stored Tiptap JSON. The durable Yjs state is written 500 ms after edits go idle; the Tiptap JSON projection, which feeds the search index, is written on a slower clock (10 s) and forced by any REST read, so a reader never sees a stale body. Viewers receive state, may publish awareness, and have sync-step-2/update messages ignored. The REST API and the collaboration layer share the same PostgreSQL row; GET and version history flush pending room state first.

## CLI mapping

The `mdocs` CLI is a thin client over this API. Stable mappings:

| CLI | API |
| --- | --- |
| `mdocs login` | `POST /auth/login` |
| `mdocs whoami` | `GET /me` |
| `mdocs list` / `tree` / `search` | `GET /documents`, `/documents/search` |
| `mdocs create --template` | `GET /templates`, `POST /documents` |
| `mdocs import` | Markdown: `POST /documents/import`; native JSON: `POST /documents` |
| `mdocs compose` | `POST /documents`; `--replace` uses version-checked `PUT /documents/:id` |
| `mdocs compose --preview` / `--dry-run` | `POST /markdown/render-html` (no save) / local only |
| `mdocs read` / `export --format json` | `GET /documents/:id`; read returns document metadata and content, JSON export returns content only |
| `mdocs update` / `table set` / `table append-rows` | `PUT /documents/:id` with `expectedVersion`; append and cell edits first read the existing document |
| `mdocs blocks list` / `blocks replace` | `GET /documents/:id` for a versioned native snapshot; range writes use version-checked `PUT /documents/:id`. Markdown is converted and native fragments are validated using the existing Markdown routes. |
| `mdocs batch update` | Offline by default; `--apply` validates native replacements with `POST /markdown/render-html`, then uses ordered, independent `PUT /documents/:id` requests with `expectedVersion` |
| `mdocs export --format markdown` or `html` | `GET /documents/:id/export` |
| `mdocs history` / `versions list` | `GET /documents/:id/history` / `GET /documents/:id/versions` |
| `mdocs links` | `GET` or `POST /documents/:id/share-link`, `DELETE /documents/:id/share-link/:linkId` |
| `mdocs versions`, `comments`, `share`, `activity`, `stats` | matching API routes |
| `mdocs trash` / `restore` / `purge` | `DELETE /documents/:id`, `POST /documents/:id/restore`, `DELETE /documents/:id/permanent` |

Any endpoint not listed above is internal and may change without notice.
