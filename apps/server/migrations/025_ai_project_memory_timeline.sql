-- Keep project-memory recency attached to settled user statements, rather than
-- to chat metadata such as a title or an unrelated later reply.
ALTER TABLE ai_chats
  ADD COLUMN IF NOT EXISTS project_memory_turn_times jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS project_memory_activity_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ai_chats_project_memory_turn_times_object'
      AND conrelid = 'ai_chats'::regclass
  ) THEN
    ALTER TABLE ai_chats
      ADD CONSTRAINT ai_chats_project_memory_turn_times_object
      CHECK (jsonb_typeof(project_memory_turn_times) = 'object');
  END IF;
END;
$$;

-- This is the shared SQL definition of an eligible, settled user/assistant
-- exchange. Indices are zero-based transcript positions, matching recall.
CREATE OR REPLACE FUNCTION ai_settled_memory_turns(transcript jsonb)
RETURNS TABLE(turn_index int, message_id text, content text)
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  WITH turns AS (
    SELECT
      (entry.ordinality - 1)::int AS idx,
      entry.value AS turn,
      lead(entry.value) OVER (ORDER BY entry.ordinality) AS next_turn
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(transcript) = 'array' THEN transcript ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS entry(value, ordinality)
  )
  SELECT
    idx,
    turn->>'id',
    turn->>'content'
  FROM turns
  WHERE turn->>'role' = 'user'
    AND coalesce(turn->>'status', 'complete') = 'complete'
    AND coalesce(turn->>'kind', 'text') = 'text'
    AND jsonb_typeof(coalesce(turn->'content', 'null'::jsonb)) = 'string'
    AND btrim(turn->>'content') <> ''
    AND next_turn->>'role' = 'assistant'
    AND coalesce(next_turn->>'status', 'complete') = 'complete'
    AND coalesce(next_turn->>'kind', 'text') = 'text'
    AND jsonb_typeof(coalesce(next_turn->'content', 'null'::jsonb)) = 'string'
    AND btrim(next_turn->>'content') <> ''
$$;

CREATE OR REPLACE FUNCTION ai_track_project_memory_turn_times()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  prior_messages jsonb := '[]'::jsonb;
  prior_times jsonb := '{}'::jsonb;
  prior_created_at timestamptz;
  next_times jsonb;
  next_activity timestamptz;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.messages IS NOT DISTINCT FROM OLD.messages THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    prior_messages := OLD.messages;
    prior_times := OLD.project_memory_turn_times;
    prior_created_at := OLD.created_at;
  END IF;

  WITH old_turns AS (
    SELECT
      message_id,
      content,
      coalesce(
        nullif(prior_times->>min(turn_index)::text, '')::timestamptz,
        prior_created_at
      ) AS observed_at
    FROM ai_settled_memory_turns(prior_messages)
    GROUP BY message_id, content
  ),
  new_turns AS (
    SELECT turn_index, message_id, content
    FROM ai_settled_memory_turns(NEW.messages)
  ),
  stamped AS (
    SELECT
      n.turn_index,
      coalesce(
        o.observed_at,
        CASE WHEN TG_OP = 'INSERT' THEN NEW.created_at ELSE statement_timestamp() END
      ) AS observed_at
    FROM new_turns n
    LEFT JOIN old_turns o
      ON o.message_id IS NOT DISTINCT FROM n.message_id
     AND o.content = n.content
  )
  SELECT
    coalesce(jsonb_object_agg(turn_index::text, to_jsonb(observed_at)), '{}'::jsonb),
    max(observed_at)
  INTO next_times, next_activity
  FROM stamped;

  NEW.project_memory_turn_times := next_times;
  NEW.project_memory_activity_at := next_activity;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS ai_chats_track_project_memory_turn_times ON ai_chats;
CREATE TRIGGER ai_chats_track_project_memory_turn_times
  BEFORE INSERT OR UPDATE OF messages ON ai_chats
  FOR EACH ROW
  EXECUTE FUNCTION ai_track_project_memory_turn_times();
