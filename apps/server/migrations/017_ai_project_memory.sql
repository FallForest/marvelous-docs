-- Per-project memory setting.
--
-- `memory_mode` decides whether saved project memory may inform a conversation:
--   off          - never read or write project memory
--   project-only - use memory scoped to this project only
--   default      - use the workspace/user default memory behaviour
--
-- Existing projects are filled with 'off' so the migration preserves the
-- behaviour they had before the column existed: nothing changes until the owner
-- explicitly opts in. Only after that backfill does the column default become
-- 'project-only', which is the intended default for projects created from now
-- on. `ADD COLUMN IF NOT EXISTS` with the inline CHECK and the idempotent
-- `SET DEFAULT` make re-running this file safe.

ALTER TABLE ai_projects
  ADD COLUMN IF NOT EXISTS memory_mode text NOT NULL DEFAULT 'off'
  CONSTRAINT ai_projects_memory_mode
    CHECK (memory_mode IN ('off', 'project-only', 'default'));

-- New rows pick up the new default; rows filled above keep their 'off' value.
ALTER TABLE ai_projects
  ALTER COLUMN memory_mode SET DEFAULT 'project-only';