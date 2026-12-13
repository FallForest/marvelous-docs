-- Workspace-level OpenAI-compatible provider overrides.
--
-- Each row replaces the deployment's environment pair for exactly one kind
-- (`chat` or `image`). The two kinds are independent on purpose: a workspace may
-- point chat at another provider while the image endpoint keeps the deployment's
-- pair, or the reverse. A missing row means "use the environment".
--
-- `api_key_envelope` holds only the AES-256-GCM envelope produced by
-- `domain/ai-provider-settings.ts`; the raw key is never written here. The
-- envelope is authenticated together with the workspace, kind, and normalized
-- base URL, so moving a row to another URL invalidates its key instead of
-- silently reusing the old one. A row whose envelope cannot be decrypted is
-- unusable: callers fail closed rather than falling back to the environment.
--
-- Safe to re-run: the table is created only when absent.

CREATE TABLE IF NOT EXISTS ai_provider_profiles (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind text NOT NULL,
  base_url text NOT NULL,
  model text NOT NULL,
  api_key_envelope text,
  responses_model text,
  image_edit_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, kind),
  CONSTRAINT ai_provider_profiles_kind CHECK (kind IN ('chat', 'image')),
  CONSTRAINT ai_provider_profiles_base_url_length CHECK (char_length(base_url) BETWEEN 1 AND 2000),
  CONSTRAINT ai_provider_profiles_model_length CHECK (char_length(model) BETWEEN 1 AND 200),
  CONSTRAINT ai_provider_profiles_responses_model_length
    CHECK (responses_model IS NULL OR char_length(responses_model) <= 200)
);