-- Private, owner-scoped AI projects.
--
-- A project is a named container with standing instructions for the
-- conversations filed under it. Like every other private AI row it belongs to
-- exactly one (workspace, user) pair, and the application always filters on
-- both columns, so no administrator bypass exists.
--
-- `ai_chats.project_id` is nullable on purpose: every conversation that
-- predates this migration, and every conversation saved without choosing a
-- project, stays unassigned. The foreign key carries the owner columns as well
-- as the id, so a chat can never be filed under somebody else's project even if
-- an application query is wrong. `ON DELETE CASCADE` is what makes deleting a
-- project remove its scoped conversations in the same statement.

CREATE TABLE IF NOT EXISTS ai_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  instructions text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_projects_name_length CHECK (char_length(name) BETWEEN 1 AND 80),
  CONSTRAINT ai_projects_name_not_blank CHECK (btrim(name) <> ''),
  CONSTRAINT ai_projects_instructions_length CHECK (char_length(instructions) <= 4000),
  -- The composite target is what lets `ai_chats` prove that a project and the
  -- chat pointing at it share the same workspace and user in one constraint.
  CONSTRAINT ai_projects_owner_key UNIQUE (id, workspace_id, user_id)
);

-- Listing a user's projects newest first.
CREATE INDEX IF NOT EXISTS ai_projects_owner_updated
  ON ai_projects(workspace_id, user_id, updated_at DESC, id DESC);

-- Added nullable: existing rows read as unassigned without a table rewrite.
ALTER TABLE ai_chats ADD COLUMN IF NOT EXISTS project_id uuid;

-- Idempotent guard: `ADD CONSTRAINT` has no IF NOT EXISTS form.
-- Migration 018 replaces `ai_chats_project_owner` with
-- `ai_chats_project_workspace` so shared-project members can create chats in
-- projects they do not own; skip re-adding the old constraint once 018 has run.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname IN ('ai_chats_project_owner', 'ai_chats_project_workspace')
      AND conrelid = 'ai_chats'::regclass
  ) THEN
    ALTER TABLE ai_chats
      ADD CONSTRAINT ai_chats_project_owner
      FOREIGN KEY (project_id, workspace_id, user_id)
      REFERENCES ai_projects(id, workspace_id, user_id)
      ON DELETE CASCADE;
  END IF;
END $$;

-- The FK lookup (project deletion) and the "chats in this project" list.
CREATE INDEX IF NOT EXISTS ai_chats_project
  ON ai_chats(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ai_chats_owner_project
  ON ai_chats(workspace_id, user_id, project_id, updated_at DESC, id DESC);