CREATE TABLE IF NOT EXISTS categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  display_order integer NOT NULL DEFAULT 0,
  seo jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS editorial_series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  name text NOT NULL,
  description text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  cover jsonb,
  seo jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS editorial_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  introduction text,
  body text,
  eyebrow text,
  sections jsonb NOT NULL DEFAULT '[]',
  actions jsonb NOT NULL DEFAULT '[]',
  cover jsonb,
  seo jsonb NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS site_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  name text NOT NULL,
  tagline text,
  description text,
  footer_title text,
  footer_description text,
  contact_email text,
  links jsonb NOT NULL DEFAULT '[]',
  logo jsonb,
  seo jsonb NOT NULL DEFAULT '{}'
);

ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_type_check;
ALTER TABLE projects ADD CONSTRAINT projects_type_check
  CHECK (type IN ('game', 'engine', 'tool', 'animation', 'artwork', 'other', 'experiment', 'prototype', 'challenge'));
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS challenge_id uuid REFERENCES projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS challenge_order integer,
  ADD COLUMN IF NOT EXISTS target integer CHECK (target > 0),
  ADD COLUMN IF NOT EXISTS lifecycle text,
  ADD COLUMN IF NOT EXISTS technologies text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS objectives text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS genres text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS started_at date,
  ADD COLUMN IF NOT EXISTS released_at date,
  ADD COLUMN IF NOT EXISTS cover jsonb,
  ADD COLUMN IF NOT EXISTS screenshots jsonb,
  ADD COLUMN IF NOT EXISTS seo jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS projects_challenge_idx ON projects(challenge_id);

ALTER TABLE articles
  ADD COLUMN IF NOT EXISTS category_id uuid REFERENCES categories(id),
  ADD COLUMN IF NOT EXISTS series_id uuid REFERENCES editorial_series(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS series_order integer,
  ADD COLUMN IF NOT EXISTS cover jsonb,
  ADD COLUMN IF NOT EXISTS seo jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS articles_category_idx ON articles(category_id);
CREATE INDEX IF NOT EXISTS articles_series_idx ON articles(series_id);

CREATE TABLE IF NOT EXISTS article_project_links (
  article_id uuid NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  PRIMARY KEY (article_id, project_id)
);
CREATE INDEX IF NOT EXISTS article_project_links_project_idx ON article_project_links(project_id);

CREATE TABLE IF NOT EXISTS project_builds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  version text NOT NULL,
  platform text NOT NULL CHECK (platform IN ('web', 'macos', 'windows', 'linux', 'other')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  released_at date,
  playable_url text,
  download_url text,
  release_notes text,
  UNIQUE (project_id, version, platform),
  CHECK (status = 'draft' OR playable_url IS NOT NULL OR download_url IS NOT NULL)
);

CREATE OR REPLACE FUNCTION check_editorial_challenge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.challenge_id IS NOT NULL THEN
    PERFORM id FROM projects WHERE id = NEW.challenge_id AND type = 'challenge' FOR SHARE;
    IF NEW.type IS DISTINCT FROM 'game' OR NOT FOUND OR NEW.challenge_id = NEW.id THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Challenge membership requires a game and a valid challenge';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.type = 'challenge' AND NEW.type IS DISTINCT FROM 'challenge'
    AND EXISTS (SELECT 1 FROM projects WHERE challenge_id = NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Remove challenge memberships before changing the type';
  END IF;
  IF NEW.lifecycle IS NOT NULL AND (
    (NEW.type = 'challenge' AND NEW.lifecycle NOT IN ('planned', 'in-progress', 'completed', 'archived'))
    OR (NEW.type IS DISTINCT FROM 'challenge' AND NEW.lifecycle NOT IN ('planned', 'in-development', 'released', 'archived'))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'Invalid lifecycle for this project type';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS projects_editorial_challenge ON projects;
CREATE TRIGGER projects_editorial_challenge BEFORE INSERT OR UPDATE OF challenge_id, type, lifecycle
  ON projects FOR EACH ROW EXECUTE FUNCTION check_editorial_challenge();

-- Existing publications are preserved until their categories are editorially reviewed.
-- New publications require a category, including drafts subsequently published through the old API.
CREATE OR REPLACE FUNCTION check_article_category() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'published' AND NEW.category_id IS NULL THEN
    IF TG_OP = 'INSERT' OR OLD.status <> 'published' OR OLD.category_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', CONSTRAINT = 'articles_primary_category_required', MESSAGE = 'A primary category is required to publish';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS articles_editorial_category ON articles;
CREATE TRIGGER articles_editorial_category BEFORE INSERT OR UPDATE OF status, category_id
  ON articles FOR EACH ROW EXECUTE FUNCTION check_article_category();
