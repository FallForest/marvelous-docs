-- Pins for private AI chats.
--
-- Pinning only remembers that its owner wants a conversation kept at the top of
-- the list: the transcript, its version and `updated_at` stay untouched, so a
-- pin never collides with a pending write and archiving or restoring a chat
-- leaves the pin, and this timestamp, as they were. NULL means unpinned; a
-- timestamp is the moment the chat was pinned, which orders pins newest first.
-- Older rows simply read as unpinned.

ALTER TABLE ai_chats ADD COLUMN IF NOT EXISTS pinned_at timestamptz;