-- Comments written by website readers. A comment has exactly one author: a CMS
-- account (user_id), a reader (reader_id), or a guest name and email held on the
-- comment itself. Deleting a reader deletes their comments, as for accounts.
ALTER TABLE comments
  ADD COLUMN IF NOT EXISTS reader_id uuid REFERENCES readers(id) ON DELETE CASCADE;

-- Serves the per-reader write limit (comments by one reader in the last minute).
CREATE INDEX IF NOT EXISTS idx_comments_reader_id_created_at
  ON comments(reader_id, created_at) WHERE reader_id IS NOT NULL;

-- Note: the new rule is added first, so it is checked against every existing row,
-- and only then is the old one dropped. Rows that passed the old rule pass the new
-- one, so a gateway revision still serving during a deploy keeps working.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'comments_one_author_check' AND conrelid = 'comments'::regclass
  ) THEN
    ALTER TABLE comments ADD CONSTRAINT comments_one_author_check CHECK (
      (user_id IS NOT NULL AND reader_id IS NULL AND guest_name IS NULL AND guest_email IS NULL)
      OR (user_id IS NULL AND reader_id IS NOT NULL AND guest_name IS NULL AND guest_email IS NULL)
      OR (user_id IS NULL AND reader_id IS NULL AND guest_name IS NOT NULL AND guest_email IS NOT NULL)
    );
  END IF;
END $$;

ALTER TABLE comments DROP CONSTRAINT IF EXISTS comments_author_check;
