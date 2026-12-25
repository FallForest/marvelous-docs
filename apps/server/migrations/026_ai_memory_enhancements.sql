-- AI memory enhancements:
--   1. Pinned flag for account saved memories so key preferences stay prioritised.
--   2. Persistent, project-scoped saved memories managed by project owners/editors.
--   3. Database-backed L2 cache for auto-synthesized project memory summaries.

ALTER TABLE ai_personalization_memories
  ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS ai_personalization_memories_owner_pinned_recent
  ON ai_personalization_memories(
    workspace_id,
    user_id,
    pinned DESC,
    coalesce(automatic_observed_at, created_at) DESC,
    id DESC
  );

CREATE TABLE IF NOT EXISTS ai_project_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES ai_projects(id) ON DELETE CASCADE,
  text text NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'manual',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_project_memories_text_length CHECK (char_length(text) BETWEEN 1 AND 300)
);

ALTER TABLE ai_project_memories
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_project_memories_source'
      AND conrelid = 'ai_project_memories'::regclass
  ) THEN
    ALTER TABLE ai_project_memories
      ADD CONSTRAINT ai_project_memories_source
      CHECK (source IN ('manual', 'automatic'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS ai_project_memories_project_recent
  ON ai_project_memories(workspace_id, project_id, pinned DESC, updated_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS ai_project_memory_summaries (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES ai_projects(id) ON DELETE CASCADE,
  cache_key text NOT NULL,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, project_id, cache_key),
  CONSTRAINT ai_project_memory_summaries_notes_array CHECK (jsonb_typeof(notes) = 'array')
);

CREATE INDEX IF NOT EXISTS ai_project_memory_summaries_project_latest
  ON ai_project_memory_summaries(workspace_id, project_id, updated_at DESC);
