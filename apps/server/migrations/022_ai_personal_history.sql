-- Opt-in account history recall is distinct from the user's saved facts.
-- It can only be enabled while saved-memory personalization is enabled.
ALTER TABLE ai_personalization
  ADD COLUMN IF NOT EXISTS history_enabled boolean NOT NULL DEFAULT false;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_personalization_history_requires_memory'
      AND conrelid = 'ai_personalization'::regclass
  ) THEN
    ALTER TABLE ai_personalization
      ADD CONSTRAINT ai_personalization_history_requires_memory
      CHECK (NOT history_enabled OR memory_enabled);
  END IF;
END $$;
