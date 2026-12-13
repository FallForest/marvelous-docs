-- A document source is an explicit plain-text snapshot. It deliberately has
-- no foreign key to documents so deleting the original cannot erase the copy.
ALTER TABLE ai_project_sources ADD COLUMN IF NOT EXISTS source_document_id uuid;
ALTER TABLE ai_project_sources ADD COLUMN IF NOT EXISTS source_document_version integer;

ALTER TABLE ai_project_sources DROP CONSTRAINT IF EXISTS ai_project_sources_kind;
ALTER TABLE ai_project_sources ADD CONSTRAINT ai_project_sources_kind
  CHECK (kind IN ('file', 'text', 'reply', 'document'));

ALTER TABLE ai_project_sources DROP CONSTRAINT IF EXISTS ai_project_sources_source_fields;
ALTER TABLE ai_project_sources ADD CONSTRAINT ai_project_sources_source_fields CHECK (
  (kind = 'reply' AND source_chat_id IS NOT NULL AND source_message_id IS NOT NULL AND source_document_id IS NULL AND source_document_version IS NULL)
  OR (kind = 'document' AND source_chat_id IS NULL AND source_message_id IS NULL AND source_document_id IS NOT NULL AND source_document_version IS NOT NULL)
  OR (kind IN ('file', 'text') AND source_chat_id IS NULL AND source_message_id IS NULL AND source_document_id IS NULL AND source_document_version IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS ai_project_sources_document_key
  ON ai_project_sources(project_id, source_document_id)
  WHERE kind = 'document';
