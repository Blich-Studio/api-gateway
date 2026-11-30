-- One-time content import. Run with psql -X -v ON_ERROR_STOP=1 -v dry_run=true first.
-- Set dry_run=false to persist. Existing editorial records take precedence.
\if :{?dry_run}
\else
  \set dry_run true
\endif
BEGIN;

INSERT INTO categories (slug, name, description, display_order) VALUES
  ('engineering', 'Engineering', 'Programming, architecture, C++, memory management, rendering and performance.', 10),
  ('game-design', 'Game Design', 'Game analysis, mechanics, systems, player experience and design theory.', 20),
  ('devlogs', 'Devlogs', 'Development progress, implementation decisions, bugs and postmortems.', 30),
  ('field-notes', 'Field Notes', 'Personal reflections, learning experiences and engineering philosophy.', 40),
  ('art-and-sound', 'Art & Sound', 'Game art, animation, music, sound design and creative experiments.', 50),
  ('studio-notes', 'Studio Notes', 'Announcements, studio updates, releases and creative direction.', 60)
ON CONFLICT DO NOTHING RETURNING slug;

INSERT INTO editorial_series (slug, name, description) VALUES
  ('modern-cpp', 'Modern C++', 'Learning modern C++ through practical game development.'),
  ('inside-games', 'Inside Games', 'Analysis of existing games and game design concepts.'),
  ('engineering-craft', 'Engineering Craft', 'Software engineering principles, AI and technical craftsmanship.')
ON CONFLICT DO NOTHING RETURNING slug;

-- These slots and settings preserve publicly shipped copy from nuxt-website origin/main (16e216c).
INSERT INTO editorial_pages (slug, title, introduction, eyebrow, body, sections, actions, seo, status) VALUES
  ('home', 'Small games. Big curiosity.', 'We make indie games and share what we learn building them.',
    'Independent games / Open workshop', 'Code, design, handmade worlds. The finished work and the experiments that get us there.',
    '[{"title":"A place to build. And figure things out.","body":"Blich Studio is my space for making games, exploring their design, and keeping the craft of programming close. The workshop is where I share the process."}]',
    '[{"label":"Explore the games","url":"/projects"},{"label":"Inside the workshop","url":"/blog"},{"label":"Meet the maker","url":"/about"}]',
    '{"title":"Independent games, open workshop","description":"We make indie games and share what we learn building them. Explore projects, experiments, and development notes from Blich Studio."}', 'published'),
  ('about', 'Games first. Curiosity always.', 'An independent space for games, experiments, and the work behind them.',
    'About / Blich Studio', NULL, jsonb_build_array(
      jsonb_build_object('title', 'Hi, I’m Filip.', 'body', $about$I’m a programmer and the founder of Blich Studio. This is where I make room for game development, design, drawing, and working with my hands.

Games are the center of the studio. Art, animation, and sound are ways to give them character—and sometimes useful experiments in their own right.

I’m taking on the [20 Games Challenge](/projects/20-games-challenge) to practise the fundamentals: solve a problem, finish a small game, understand what worked, and carry that lesson into the next one.

This workshop is for fellow developers and designers who like seeing how things are made, and players curious about what comes next.$about$),
      jsonb_build_object('title', 'Work, with context.', 'body', $about$[Games & experiments](/projects) collects the projects. Each page points to the work and any available places to try it or see more.

[The workshop](/blog) holds development notes, making-of stories, and lessons from the process. You can follow new notes with [RSS](/feed.xml).$about$)),
    '[{"label":"Contact the studio","url":"/contact"}]',
    '{"title":"About the studio","description":"Blich Studio is Filip Černý’s independent game-making workshop: code, design, handmade art, and lessons from the process."}', 'published'),
  ('projects', 'Built from curiosity.', 'Small games, ongoing experiments, and the art and tools around them. Open a project to see what it is and where it’s going.',
    'Games / Experiments / Things made', NULL, '[]', '[]', '{"title":"Games & experiments"}', 'published'),
  ('blog', 'How it’s made. What we learn.', 'Development notes, making-of stories, and the decisions behind the work.',
    'Workshop / Notes from the process', NULL, '[{"title":"Follow a journey.","body":""}]', '[]', '{"title":"Workshop"}', 'published'),
  ('contact', 'Say hello. Compare notes.', 'A question about a game, an idea to share, or something you’re making? Here’s where to find Blich Studio.',
    'Contact / Around the web', NULL, '[]', '[]', '{"title":"Contact"}', 'published')
ON CONFLICT DO NOTHING RETURNING slug;

INSERT INTO site_settings (name, tagline, description, footer_title, footer_description, contact_email, links, seo)
VALUES ('Blich Studio', 'Small games. Big curiosity.', 'We make indie games and share what we learn building them.',
  'More from the workbench.', 'New builds, development notes, and things learned along the way.',
  'filip@blichstudio.com', '[
    {"label":"Discord","url":"https://discord.gg/Wsem6Fnw8e","description":"Talk games, share feedback, and compare notes."},
    {"label":"itch.io","url":"https://blich-studio.itch.io/","description":"Find the studio’s games and experiments."},
    {"label":"YouTube","url":"https://www.youtube.com/@blichstudio.prague","description":"Videos from the studio and the work behind the games."},
    {"label":"GitHub","url":"https://github.com/Blich-Studio","description":"Code, tools, and open development."},
    {"label":"Instagram","url":"https://instagram.com/blichstudio.prague","description":"Artwork, making-of photos, and studio moments."},
    {"label":"TikTok","url":"https://tiktok.com/@blichstudio.prague","description":"Short videos from the workbench."},
    {"label":"X","url":"https://x.com/BlichStudio","description":"Studio updates and conversations."}
  ]', '{"description":"We make indie games and share what we learn building them."}')
ON CONFLICT DO NOTHING RETURNING name;

UPDATE projects SET type = 'challenge', target = 20
WHERE slug = '20-games-challenge' AND target IS NULL AND lifecycle IS NULL
  AND type IS DISTINCT FROM 'challenge' AND challenge_id IS NULL
RETURNING slug, status;

-- When provided, editor_id must refer to the real, verified CMS editor responsible
-- for previously absent initial entries. New records remain drafts.
\if :{?editor_id}
INSERT INTO projects (title, slug, description, short_description, author_id, type, lifecycle, target, status)
SELECT '20 Games Challenge', '20-games-challenge',
  'Practise the fundamentals by finishing small games and applying what each one teaches to the next.',
  'A challenge to make 20 small games.', id, 'challenge', 'in-progress', 20, 'draft'
FROM users WHERE id = :'editor_id'::uuid AND is_verified AND role IN ('writer','admin')
ON CONFLICT DO NOTHING RETURNING slug, status;

INSERT INTO projects (title, slug, description, short_description, author_id, type, lifecycle,
  challenge_id, challenge_order, technologies, genres, status)
SELECT 'Pong', 'pong', 'The first practice game in the 20 Games Challenge, built with modern C++ and SFML.',
  'A small arcade game made with modern C++ and SFML.', u.id, 'game', 'in-development',
  c.id, 1, ARRAY['C++','SFML'], ARRAY['Arcade'], 'draft'
FROM users u JOIN projects c ON c.slug = '20-games-challenge' AND c.type = 'challenge'
WHERE u.id = :'editor_id'::uuid AND u.is_verified AND u.role IN ('writer','admin')
ON CONFLICT DO NOTHING RETURNING slug, status;
\endif

-- Preserve legacy metadata; editors review uncategorized articles before assignment.
SELECT slug, status FROM articles WHERE category_id IS NULL ORDER BY slug;

\if :dry_run
  ROLLBACK;
\else
  COMMIT;
\endif
