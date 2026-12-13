-- Private, reusable inputs attached to one AI project.
--
-- A source belongs to exactly one project, and the project already proves the
-- owning (workspace, user) pair. Carrying all three columns into the foreign
-- key means a source can never be filed under somebody else's project even if
-- an application query forgets one of the filters. `ON DELETE CASCADE` removes
-- a project's sources with the project itself.
--
-- Bytes are immutable. Text and reply sources are snapshots stored as UTF-8 in
-- `data`: a reply deliberately keeps no foreign key to its chat or message, so
-- moving or deleting the original conversation cannot change or remove the
-- source after it was added. `source_chat_id` / `source_message_id` are kept
-- only to make a repeated reply request idempotent.
--
-- `search_text` is a bounded, NUL-free projection of textual content used by
-- the project-context loader. It is nullable because binary files have nothing
-- searchable, and it is only accepted for MIME types whose bytes are text.
-- `data` remains the canonical bytes served by the download route.

CREATE TABLE IF NOT EXISTS ai_project_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  kind text NOT NULL,
  name text NOT NULL,
  mime_type text NOT NULL,
  size integer NOT NULL,
  data bytea NOT NULL,
  search_text text,
  source_chat_id uuid,
  source_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_project_sources_project_owner
    FOREIGN KEY (project_id, workspace_id, user_id)
    REFERENCES ai_projects(id, workspace_id, user_id)
    ON DELETE CASCADE,
  CONSTRAINT ai_project_sources_kind CHECK (kind IN ('file', 'text', 'reply')),
  CONSTRAINT ai_project_sources_name CHECK (
    char_length(name) BETWEEN 1 AND 255 AND btrim(name) <> ''
  ),
  CONSTRAINT ai_project_sources_mime CHECK (
    mime_type IN (
      'image/png',
      'image/jpeg',
      'image/webp',
      'application/pdf',
      'text/plain',
      'text/markdown',
      'text/csv',
      'application/json',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    )
  ),
  CONSTRAINT ai_project_sources_size CHECK (size BETWEEN 1 AND 8388608),
  CONSTRAINT ai_project_sources_data_size CHECK (octet_length(data) = size),
  CONSTRAINT ai_project_sources_search_text CHECK (
    search_text IS NULL OR (
      char_length(search_text) <= 12000
      AND (mime_type LIKE 'text/%' OR mime_type = 'application/json')
    )
  ),
  -- A reply names the exact stored turn it snapshots; every other kind carries
  -- no reply key. This is what makes the partial unique index below meaningful.
  CONSTRAINT ai_project_sources_source_fields CHECK (
    (kind = 'reply' AND source_chat_id IS NOT NULL AND source_message_id IS NOT NULL)
    OR (kind IN ('file', 'text') AND source_chat_id IS NULL AND source_message_id IS NULL)
  ),
  -- Text and reply rows are always plain text. Textual files keep their sniffed
  -- MIME type so a download still reports what the bytes actually are.
  CONSTRAINT ai_project_sources_text_mime CHECK (
    kind NOT IN ('text', 'reply') OR mime_type = 'text/plain'
  )
);

-- Project listing and the project-row lock's follow-up quota read both start
-- from the project id; the owner columns are part of the index so no lookup can
-- accidentally drop them from the filter.
CREATE INDEX IF NOT EXISTS ai_project_sources_project_recent
  ON ai_project_sources(project_id, workspace_id, user_id, created_at DESC, id DESC);

-- Retrying the same reply must not create a second snapshot. The key is the
-- (chat, message) pair *within one project*; a row of another kind has NULLs
-- and is excluded by the predicate.
CREATE UNIQUE INDEX IF NOT EXISTS ai_project_sources_reply_key
  ON ai_project_sources(project_id, source_chat_id, source_message_id)
  WHERE kind = 'reply';