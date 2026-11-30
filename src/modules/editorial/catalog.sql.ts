export const catalogSql = `
WITH public_projects AS (
  SELECT * FROM projects WHERE status = 'published'
), public_articles AS (
  SELECT * FROM articles WHERE status = 'published'
), eligible_series AS (
  SELECT s.* FROM editorial_series s
  WHERE s.status = 'published' AND EXISTS (SELECT 1 FROM public_articles a WHERE a.series_id = s.id)
)
SELECT
  (SELECT to_jsonb(s) - 'id' FROM site_settings s WHERE id) settings,
  ARRAY(SELECT to_jsonb(p) FROM editorial_pages p WHERE status = 'published' ORDER BY slug) pages,
  ARRAY(SELECT to_jsonb(c) FROM categories c ORDER BY display_order, name, slug) categories,
  ARRAY(SELECT to_jsonb(s) FROM eligible_series s ORDER BY name, slug) series,
  ARRAY(SELECT jsonb_build_object(
    'id', a.id, 'slug', a.slug, 'title', a.title, 'perex', a.perex, 'featured', a.featured,
    'category_id', a.category_id, 'series_id', s.id, 'series_order', a.series_order,
    'cover', a.cover, 'cover_image_url', a.cover_image_url, 'seo', a.seo,
    'published_at', a.published_at, 'updated_at', a.updated_at, 'read_time',
    GREATEST(1, CEIL(cardinality(regexp_split_to_array(trim(a.content), '\\s+')) / 200.0)),
    'tag_ids', ARRAY(SELECT tag_id FROM article_tags WHERE article_id = a.id),
    'project_ids', ARRAY(SELECT p.id FROM public_projects p WHERE p.id = a.project_id
      OR EXISTS (SELECT 1 FROM article_project_links l WHERE l.article_id = a.id AND l.project_id = p.id))
  ) FROM public_articles a LEFT JOIN eligible_series s ON s.id = a.series_id
    ORDER BY a.published_at DESC NULLS LAST, a.slug) articles,
  ARRAY(SELECT to_jsonb(p) - ARRAY['author_id', 'description', 'embed_url', 'archive_url', 'license',
    'external_url', 'github_url', 'itchio_url', 'steam_url', 'youtube_url', 'video_url',
    'likes_count', 'views_count', 'created_at', 'gallery_urls', 'screenshots', 'objectives', 'genres']
    || jsonb_build_object('challenge_id', c.id)
    FROM public_projects p LEFT JOIN public_projects c ON c.id = p.challenge_id
    ORDER BY p.published_at DESC NULLS LAST, p.slug) projects,
  ARRAY(SELECT to_jsonb(t) FROM tags t WHERE EXISTS (
    SELECT 1 FROM article_tags at JOIN public_articles a ON a.id = at.article_id WHERE at.tag_id = t.id
  ) ORDER BY t.name, t.slug) tags
`
