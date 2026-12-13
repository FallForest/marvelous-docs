-- Persistent Study Mode for a conversation.
--
-- Study Mode is a chat-level presentation mode, not a property of any single
-- message: every client that reopens the conversation has to know whether it
-- was a study session, so the flag lives on the chat row rather than in the
-- transcript. It is independent of `mode` (auto/chat/image), which describes how
-- the assistant answers, so it gets its own column instead of another value in
-- that CHECK. Existing rows keep behaving exactly as before: false.
--
-- Safe to re-run: the column is added only when absent, and the DEFAULT covers
-- every existing row without a table rewrite on modern PostgreSQL.

ALTER TABLE ai_chats
  ADD COLUMN IF NOT EXISTS study_mode boolean NOT NULL DEFAULT false;