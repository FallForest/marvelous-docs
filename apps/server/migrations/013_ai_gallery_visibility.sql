-- Gallery visibility for generated image assets.
--
-- Hiding an asset only remembers that its owner asked the gallery to omit it;
-- the row, its bytes and every transcript reference stay untouched, so a chat
-- and its saved versions keep rendering the image and restoring the tile is a
-- single column reset. NULL means visible, a timestamp means hidden.

ALTER TABLE ai_chat_assets ADD COLUMN IF NOT EXISTS gallery_hidden_at timestamptz;