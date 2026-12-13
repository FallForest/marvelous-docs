-- Personal project pins. Pin state belongs to the caller, not the project, so
-- shared project members can order their own workspace without affecting peers.
CREATE TABLE IF NOT EXISTS ai_project_pins (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, project_id),
  CONSTRAINT ai_project_pins_project_workspace
    FOREIGN KEY (project_id, workspace_id)
    REFERENCES ai_projects(id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS ai_project_pins_order
  ON ai_project_pins(workspace_id, user_id, pinned_at DESC, project_id DESC);
