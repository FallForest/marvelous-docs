-- Private AI input files uploaded by one user.
--
-- Every row is scoped to exactly one (workspace, user) pair. The API always
-- filters on both columns, so even an administrator cannot read another
-- account's file by guessing its id. Bytes are immutable and are only ever
-- read through the authenticated download route or the Responses transport.

CREATE TABLE IF NOT EXISTS ai_chat_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  mime_type text NOT NULL,
  size integer NOT NULL,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_chat_files_name CHECK (length(name) BETWEEN 1 AND 255),
  CONSTRAINT ai_chat_files_size CHECK (size BETWEEN 1 AND 8388608),
  CONSTRAINT ai_chat_files_data_size CHECK (octet_length(data) = size),
  CONSTRAINT ai_chat_files_mime CHECK (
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
  )
);

CREATE INDEX IF NOT EXISTS ai_chat_files_owner
  ON ai_chat_files(workspace_id, user_id, created_at DESC);
