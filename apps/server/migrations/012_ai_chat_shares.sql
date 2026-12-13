-- Public, immutable snapshots of private AI chats.
--
-- A row stores the owner and the exact public projection selected when the
-- link was created: no files, versions, errors, prompts, settings, data URLs,
-- or live chat reference. The token itself is never stored, only its SHA-256
-- digest, so a database read cannot recover a working capability.

CREATE TABLE IF NOT EXISTS ai_chat_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chat_id uuid NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_chat_shares_token_hash_format
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ai_chat_shares_snapshot_shape CHECK (
    jsonb_typeof(snapshot) = 'object'
    AND jsonb_typeof(snapshot->'title') = 'string'
    AND char_length(snapshot->>'title') <= 500
    AND jsonb_typeof(snapshot->'messages') = 'array'
    AND jsonb_array_length(snapshot->'messages') <= 160
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_chat_shares_token_hash
  ON ai_chat_shares(token_hash);
CREATE INDEX IF NOT EXISTS ai_chat_shares_chat
  ON ai_chat_shares(chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_chat_shares_owner
  ON ai_chat_shares(workspace_id, user_id, created_at DESC);
