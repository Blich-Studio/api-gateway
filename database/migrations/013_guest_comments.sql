ALTER TABLE comments ALTER COLUMN user_id DROP NOT NULL;
ALTER TABLE comments
  ADD COLUMN IF NOT EXISTS guest_name varchar(100),
  ADD COLUMN IF NOT EXISTS guest_email varchar(254);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'comments_author_check' AND conrelid = 'comments'::regclass) THEN
    ALTER TABLE comments ADD CONSTRAINT comments_author_check CHECK (
      (user_id IS NOT NULL AND guest_name IS NULL AND guest_email IS NULL)
      OR (user_id IS NULL AND guest_name IS NOT NULL AND guest_email IS NOT NULL)
    );
  END IF;
END $$;
