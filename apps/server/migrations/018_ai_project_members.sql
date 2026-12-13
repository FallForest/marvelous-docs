-- Shared AI projects and project membership.
--
-- Until now a project was owned by exactly one (workspace, user) pair, and
-- `ai_chats_project_owner` proved that every conversation filed under a project
-- carried that same owner. Sharing means other workspace members may add
-- conversations to a project, so the chat foreign key is narrowed to the
-- (project, workspace) pair: authorship of a chat is no longer implied by the
-- project owner. Row visibility for reads and write authorization are handled
-- by the application lane that consumes `ai_project_access`; this migration only
-- supplies the durable shape.
--
-- The owner composite foreign key on `ai_project_sources` deliberately stays:
-- sources are still owner-only. `ai_projects_owner_key` therefore stays as the
-- target of that constraint even though the chat FK no longer uses it.
--
-- Every statement below is safe to re-run: columns use IF NOT EXISTS, constraints
-- and indexes are guarded by catalog checks, and the view is CREATE OR REPLACE.

-- Sharing is opt-in, so existing projects keep behaving exactly as before.
ALTER TABLE ai_projects
  ADD COLUMN IF NOT EXISTS is_shared boolean NOT NULL DEFAULT false;

-- A shared project's memory is shared project memory; no other mode makes sense.
-- Normalize first so the constraint can be added over any pre-existing partial
-- state, then guard the constraint itself.
UPDATE ai_projects
  SET memory_mode = 'project-only'
  WHERE is_shared AND memory_mode <> 'project-only';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_projects_shared_memory_mode'
      AND conrelid = 'ai_projects'::regclass
  ) THEN
    ALTER TABLE ai_projects
      ADD CONSTRAINT ai_projects_shared_memory_mode
      CHECK (NOT is_shared OR memory_mode = 'project-only');
  END IF;
END $$;

-- New foreign-key target for chats: the id and the workspace, without the user.
-- `id` alone is already unique via the primary key, but a foreign key needs the
-- exact unique constraint it references, and the workspace column is what keeps
-- a chat from crossing workspace boundaries.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_projects_workspace_key'
      AND conrelid = 'ai_projects'::regclass
  ) THEN
    ALTER TABLE ai_projects
      ADD CONSTRAINT ai_projects_workspace_key UNIQUE (id, workspace_id);
  END IF;
END $$;

-- Narrow the chat foreign key. Existing rows already satisfied the stronger
-- owner key, so every one of them satisfies the (project, workspace) key: the
-- swap preserves all rows. Dropping the old constraint is done first under
-- IF EXISTS so a re-run is quiet.
ALTER TABLE ai_chats
  DROP CONSTRAINT IF EXISTS ai_chats_project_owner;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ai_chats_project_workspace'
      AND conrelid = 'ai_chats'::regclass
  ) THEN
    ALTER TABLE ai_chats
      ADD CONSTRAINT ai_chats_project_workspace
      FOREIGN KEY (project_id, workspace_id)
      REFERENCES ai_projects(id, workspace_id)
      ON DELETE CASCADE;
  END IF;
END $$;

-- The membership row itself: which workspace member may use a project, and
-- whether they may only chat in it or also edit the project. Membership is
-- workspace-scoped so a project can never be shared outside its workspace, and
-- the owner is not stored here.
CREATE TABLE IF NOT EXISTS ai_project_members (
  project_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_project_members_pkey PRIMARY KEY (project_id, user_id),
  CONSTRAINT ai_project_members_role CHECK (role IN ('chat', 'edit')),
  CONSTRAINT ai_project_members_project
    FOREIGN KEY (project_id, workspace_id)
    REFERENCES ai_projects(id, workspace_id)
    ON DELETE CASCADE,
  CONSTRAINT ai_project_members_membership
    FOREIGN KEY (workspace_id, user_id)
    REFERENCES memberships(workspace_id, user_id)
    ON DELETE CASCADE
);

-- "Projects shared with me": the membership branch of the access view and the
-- member-facing project list both start from the caller's (workspace, user).
CREATE INDEX IF NOT EXISTS ai_project_members_user
  ON ai_project_members(workspace_id, user_id, project_id);

-- "Members of this project": join helper for a project's member list.
CREATE INDEX IF NOT EXISTS ai_project_members_project
  ON ai_project_members(project_id, workspace_id, user_id);

-- One row per (project, user) that may use the project, with the role that
-- authorizes reads and writes. Owners come from `ai_projects`; members come from
-- `ai_project_members`. The membership branch excludes a row whose user is the
-- owner, so an accidentally inserted owner membership cannot produce a second,
-- weaker row for the same project.
CREATE OR REPLACE VIEW ai_project_access AS
SELECT
  'owner'::text AS role,
  p.user_id,
  p.id AS project_id,
  p.workspace_id
FROM ai_projects p
UNION ALL
SELECT
  m.role,
  m.user_id,
  m.project_id,
  m.workspace_id
FROM ai_project_members m
JOIN ai_projects p
  ON p.id = m.project_id
 AND p.workspace_id = m.workspace_id
WHERE m.user_id <> p.user_id;