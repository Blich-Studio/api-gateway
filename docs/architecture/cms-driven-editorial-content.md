# ADR 0016 — CMS-driven editorial content

The existing Nuxt admin, NestJS API and PostgreSQL database remain the editorial system. Studio copy, selected features, media metadata, SEO, titles, identifiers and editorial relationships live in CMS records. Application code defines presentation, route slots, access rules, publication and lifecycle statuses, build platforms and generic sorting.

## Data ownership

- An article has one category, optional series membership and order, reusable tags, and project references. The existing primary project reference is retained for compatibility. Additional project references live in a junction table. Both reference the same project namespace, which includes challenges. Inverse views derive their entries from these references.
- Games point to their parent challenge. Challenge membership and order are editable on game records. Challenges share the project table and route namespace, so the existing unique slug constraint prevents ambiguity. A published game with lifecycle `released` contributes to its challenge's completion count. The displayed progress bar caps at 100%, while the count remains accurate if more games are released than the target.
- Each build belongs to one project and has separate publication state. Public project pages show published builds from published projects. Categories and tags become publicly discoverable through published articles. Series must also be published and contain at least one publicly visible article.
- The CMS owns the named page slots and singleton site settings. Existing GCS assets remain usable and editorial metadata can reference uploaded media by URL with alt text and captions. The site validates rendered links and sanitizes Markdown.

## Retrieval and publication

The site requests the anonymous catalog once per navigation, including full SSR requests. The catalog query returns indexed relationships and listing metadata in one database snapshot. Separate public detail queries fetch the article body or project detail at its slug. The website forwards no browser session or draft headers to these read endpoints. The API derives visibility from stored publication status. RSS and sitemap use the same catalog.

The Nitro application renders dynamic routes. Slug routes support arbitrary new records and retain UUID compatibility through redirects. Technical navigation and old channel redirects are service-owned. Published data, feed responses and HTML use `Cache-Control: no-store`. Changes appear on the next request or navigation. An already open page updates when refreshed. There is no separate regeneration service or record-specific invalidation.

Draft preview stays in the authenticated CMS Markdown editor. The existing authenticated API serves drafts only to verified owners or administrators. Public queries and caches are independent of this path. Guest comment writes are restricted to published targets. Email stays private and moderation is required before publication.

Schema migrations and the Studio import live outside public application sources. Data import is separate from application boot and requires an explicit execution decision. Technical selectors, layout constants and isolated test fixtures are permissible. Editorial fallback literals and runtime fixture imports violate this decision.

The website release workflow runs structural boundary checks, generic derivation tests, type checking and a production build. The cross-repository independence script exercises real CMS API writes and the same built website against isolated PostgreSQL. Re-run both and update the provenance and acceptance evidence when adding a public content surface.

> If adding or updating editorial content requires changing frontend source code, investigate the architecture before implementing the change.
