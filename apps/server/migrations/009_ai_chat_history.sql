-- Private, per-user AI chat history and the images referenced by it.
--
-- Each row is owned by exactly one (workspace, user) pair. Application queries
-- include both columns, so an administrator is still confined to their own
-- chats. Deleting either the workspace or the user removes the rows.

CREATE TABLE IF NOT EXISTS ai_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  mode text NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto','chat','image')),
  messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  versions jsonb NOT NULL DEFAULT '[]'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_chats_messages_array CHECK (jsonb_typeof(messages) = 'array'),
  CONSTRAINT ai_chats_versions_array CHECK (jsonb_typeof(versions) = 'array')
);
CREATE INDEX IF NOT EXISTS ai_chats_owner_updated
  ON ai_chats(workspace_id, user_id, archived, updated_at DESC);

-- An image emitted by the provider. A row holds either bounded raster bytes
-- with a sniffed MIME type, or an already validated credential-free HTTPS URL.
-- It never holds a data URL supplied by a transcript.
--
-- Assets have no FK to a chat: message and version branches may share one, so
-- they live for the lifetime of their owner/workspace. Unreferenced rows are
-- intentionally not swept here; see domain/ai-assets.ts for the lifetime note.
CREATE TABLE IF NOT EXISTS ai_chat_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type text,
  data bytea,
  url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_chat_assets_payload CHECK (
    (data IS NOT NULL AND url IS NULL) OR (data IS NULL AND url IS NOT NULL)
  ),
  CONSTRAINT ai_chat_assets_data_size CHECK (
    data IS NULL OR octet_length(data) BETWEEN 1 AND 15728640
  ),
  CONSTRAINT ai_chat_assets_mime CHECK (
    mime_type IS NULL OR mime_type IN ('image/png','image/jpeg','image/gif','image/webp','image/avif')
  ),
  CONSTRAINT ai_chat_assets_data_type CHECK (data IS NULL OR mime_type IS NOT NULL),
  CONSTRAINT ai_chat_assets_url CHECK (
    url IS NULL OR (url LIKE 'https://%' AND length(url) <= 4096)
  )
);
CREATE INDEX IF NOT EXISTS ai_chat_assets_owner
  ON ai_chat_assets(workspace_id, user_id, created_at DESC);
