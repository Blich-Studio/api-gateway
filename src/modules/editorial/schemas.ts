import { z } from 'zod'

export const slug = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const name = z.string().trim().min(1).max(200)
const text = z.string().trim().min(1).max(100_000)
const webUrl = z.url({ protocol: /^https?$/ })
const linkUrl = z.union([webUrl, z.string().regex(/^\/(?!\/)[a-zA-Z0-9/?#%&=_.+-]*$/)])
const media = z.strictObject({ url: linkUrl, alt: name, caption: text.optional() })
const seo = z.strictObject({
  title: name.optional(),
  description: text.optional(),
  socialImage: media.optional(),
  canonicalUrl: webUrl.optional(),
  noIndex: z.boolean().optional(),
})
const action = z.strictObject({ label: name, url: linkUrl, description: text.optional() })
const status = z.enum(['draft', 'published'])
const order = z.number().int().min(0).max(2147483647)

export const editorialModels = {
  categories: {
    table: 'categories',
    schema: z.strictObject({
      slug,
      name,
      description: text,
      displayOrder: order.optional(),
      seo: seo.optional(),
    }),
  },
  series: {
    table: 'editorial_series',
    schema: z.strictObject({
      slug,
      name,
      description: text,
      status,
      cover: media.nullable().optional(),
      seo: seo.optional(),
    }),
  },
  pages: {
    table: 'editorial_pages',
    schema: z.strictObject({
      slug,
      title: name,
      status,
      introduction: text.nullable().optional(),
      body: text.nullable().optional(),
      eyebrow: name.nullable().optional(),
      cover: media.nullable().optional(),
      sections: z
        .array(z.strictObject({ title: name, body: z.string().max(100_000) }))
        .max(25)
        .optional(),
      actions: z.array(action).max(20).optional(),
      seo: seo.optional(),
    }),
  },
  settings: {
    table: 'site_settings',
    schema: z.strictObject({
      name,
      tagline: name.nullable().optional(),
      description: text.nullable().optional(),
      footerTitle: name.nullable().optional(),
      footerDescription: text.nullable().optional(),
      contactEmail: z.email().nullable().optional(),
      links: z.array(action).max(30).optional(),
      logo: media.nullable().optional(),
      seo: seo.optional(),
    }),
  },
  builds: {
    table: 'project_builds',
    schema: z.strictObject({
      projectId: z.uuid(),
      version: name,
      platform: z.enum(['web', 'macos', 'windows', 'linux', 'other']),
      status,
      releasedAt: z.iso.date().nullable().optional(),
      playableUrl: webUrl.nullable().optional(),
      downloadUrl: webUrl.nullable().optional(),
      releaseNotes: text.nullable().optional(),
    }),
  },
} as const

export const articleEditorial = z.strictObject({
  categoryId: z.uuid().nullable().optional(),
  seriesId: z.uuid().nullable().optional(),
  seriesOrder: order.nullable().optional(),
  cover: media.nullable().optional(),
  seo: seo.optional(),
  projectIds: z.array(z.uuid()).max(100).optional(),
})
export const projectEditorial = z.strictObject({
  challengeId: z.uuid().nullable().optional(),
  challengeOrder: order.nullable().optional(),
  lifecycle: z
    .enum(['planned', 'in-progress', 'in-development', 'completed', 'released', 'archived'])
    .nullable()
    .optional(),
  target: order.positive().nullable().optional(),
  cover: media.nullable().optional(),
  screenshots: z.array(media).max(50).nullable().optional(),
  technologies: z.array(name).max(50).optional(),
  objectives: z.array(text).max(50).optional(),
  genres: z.array(name).max(50).optional(),
  startedAt: z.iso.date().nullable().optional(),
  releasedAt: z.iso.date().nullable().optional(),
  seo: seo.optional(),
})
