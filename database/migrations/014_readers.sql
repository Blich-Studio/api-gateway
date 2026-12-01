-- Reader accounts for the public website. A reader is recognised by the Firebase
-- uid only. Note: no email and no credential column exists here, by design.
CREATE TABLE IF NOT EXISTS readers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid varchar(128) NOT NULL UNIQUE,
  display_name varchar(100) NOT NULL CHECK (btrim(display_name) <> ''),
  avatar_url varchar(2048),
  -- Note: the staff link is created here so later work needs no second migration.
  staff_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  last_sign_in_at timestamptz NOT NULL DEFAULT NOW(),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS update_readers_updated_at ON readers;
CREATE TRIGGER update_readers_updated_at
  BEFORE UPDATE ON readers
  FOR EACH ROW
  EXECUTE FUNCTION update_updated_at_column();

-- One row per signed-in browser. Only SHA-256 hashes of refresh tokens are stored.
CREATE TABLE IF NOT EXISTS reader_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reader_id uuid NOT NULL REFERENCES readers(id) ON DELETE CASCADE,
  refresh_token_hash char(64) NOT NULL UNIQUE,
  previous_token_hash char(64),
  rotated_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reader_sessions_reader_id ON reader_sessions(reader_id);
CREATE INDEX IF NOT EXISTS idx_reader_sessions_previous_token_hash
  ON reader_sessions(previous_token_hash) WHERE previous_token_hash IS NOT NULL;
