-- Private, per-user AI personalization.
--
-- Instructions and saved memories belong to exactly one (workspace, user)
-- pair. Every application query includes both columns, so an administrator is
-- still confined to their own rows. Deleting either the workspace or the user
-- removes the settings row and, through the composite foreign key, its memories.

CREATE TABLE IF NOT EXISTS ai_personalization (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  instructions text NOT NULL DEFAULT '',
  memory_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id),
  CONSTRAINT ai_personalization_instructions_length CHECK (char_length(instructions) <= 4000)
);

CREATE TABLE IF NOT EXISTS ai_personalization_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_personalization_memories_text_length CHECK (char_length(text) BETWEEN 1 AND 300),
  CONSTRAINT ai_personalization_memories_owner
    FOREIGN KEY (workspace_id, user_id)
    REFERENCES ai_personalization(workspace_id, user_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ai_personalization_memories_owner_recent
  ON ai_personalization_memories(workspace_id, user_id, created_at DESC);
