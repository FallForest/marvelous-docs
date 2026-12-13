-- Automatic account preferences are separate from manually saved facts.
ALTER TABLE ai_personalization
  ADD COLUMN IF NOT EXISTS automatic_memory_enabled boolean NOT NULL DEFAULT false;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_personalization_automatic_memory_requires_memory'
      AND conrelid = 'ai_personalization'::regclass
  ) THEN
    ALTER TABLE ai_personalization
      ADD CONSTRAINT ai_personalization_automatic_memory_requires_memory
      CHECK (NOT automatic_memory_enabled OR memory_enabled);
  END IF;
END $$;

ALTER TABLE ai_personalization_memories
  ADD COLUMN IF NOT EXISTS automatic_slot text,
  ADD COLUMN IF NOT EXISTS automatic_observed_at timestamptz;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_personalization_memories_automatic_metadata'
      AND conrelid = 'ai_personalization_memories'::regclass
  ) THEN
    ALTER TABLE ai_personalization_memories
      ADD CONSTRAINT ai_personalization_memories_automatic_metadata
      CHECK ((automatic_slot IS NULL) = (automatic_observed_at IS NULL));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ai_personalization_memories_automatic_slot
  ON ai_personalization_memories(workspace_id, user_id, automatic_slot)
  WHERE automatic_slot IS NOT NULL;
