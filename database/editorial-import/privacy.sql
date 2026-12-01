-- One-time import of the privacy page record that reader sign-in depends on.
-- Run with psql -X -v ON_ERROR_STOP=1 -v dry_run=true first; set dry_run=false to persist.
-- An existing record with slug 'privacy' takes precedence and is left untouched:
-- after this import the text is edited in the CMS under Editorial, Pages.
--
-- The website shows no Sign in until this record is published. Its introduction
-- is the short notice in the sign-in dialog and is shown as plain text, so it
-- carries no Markdown; the sections are the full page and may.
\if :{?dry_run}
\else
  \set dry_run true
\endif
BEGIN;

INSERT INTO editorial_pages (slug, title, introduction, eyebrow, body, sections, actions, seo, status) VALUES
  ('privacy', 'Privacy',
    'Signing in gives you a name on this site. We keep the name and picture from your Google account. Your email address stays with our sign-in service and is never stored in the site’s database or shown to anyone. Comments you post are public. To have your account and comments deleted, write to us through the contact page.',
    'Privacy / Reader accounts', NULL, jsonb_build_array(
      jsonb_build_object('title', 'What we keep', 'body', $privacy$When you sign in we create a reader account holding your display name, the address of your profile picture, and the dates you signed in. Comments you post are stored with that account.$privacy$),
      jsonb_build_object('title', 'Your email address', 'body', $privacy$Sign-in is handled by Firebase Authentication, a Google service the studio runs. It holds your email address so it can recognise you next time. The website and its database never store it, it is never shown on the site, and we do not send you email.$privacy$),
      jsonb_build_object('title', 'Cookies', 'body', $privacy$Signing in sets two cookies that keep you signed in for 30 days from your last visit. They are removed when you sign out. Scripts on the page cannot read them. Google may set its own cookies in its sign-in window.$privacy$),
      jsonb_build_object('title', 'What is public', 'body', $privacy$Your display name, your picture and your comments are visible to everyone. Your picture is loaded from Google’s servers.$privacy$),
      jsonb_build_object('title', 'Deleting your account', 'body', $privacy$Ask through the [contact page](/contact) and we will delete your account, your comments and your sign-in record. Replies other people wrote under your comments are removed with them.$privacy$)),
    '[{"label":"Contact the studio","url":"/contact"}]',
    '{"title":"Privacy","description":"What Blich Studio keeps when you sign in, and how to have it deleted."}', 'published')
ON CONFLICT DO NOTHING RETURNING slug, status;

\if :dry_run
  ROLLBACK;
\else
  COMMIT;
\endif
