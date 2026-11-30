import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { POSTGRES_CLIENT } from '../database/postgres.module'
import { articleEditorial, editorialModels, projectEditorial } from './schemas'
import { catalogSql } from './catalog.sql'

type Fields = Record<string, unknown>
const jsonColumns = new Set(['seo', 'cover', 'logo', 'screenshots', 'sections', 'actions', 'links'])

function databaseFields(fields: Fields): Array<[string, unknown]> {
  return Object.entries(fields).map(([key, value]) => {
    const column = key.replace(/[A-Z]/g, char => '_' + char.toLowerCase())
    return [column, value !== null && jsonColumns.has(column) ? JSON.stringify(value) : value]
  })
}

function parse<T>(
  schema: {
    safeParse(value: unknown):
      | { success: true; data: T }
      | {
          success: false
          error: { issues: ReadonlyArray<{ path: PropertyKey[]; message: string }> }
        }
  },
  body: unknown
): T {
  const result = schema.safeParse(body)
  if (result.success) return result.data
  throw new BadRequestException(
    result.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join('; ')
  )
}

function databaseError(error: unknown): never {
  const { code } = error as { code?: string }
  if (code === '23505') throw new ConflictException('A record with that identifier already exists')
  if (code === '23503' || code === '23514')
    throw new BadRequestException('Invalid relationship or publication settings')
  throw error
}

@Injectable()
export class EditorialService {
  constructor(@Inject(POSTGRES_CLIENT) private readonly db: Pool) {}

  async catalog(): Promise<unknown> {
    return (await this.db.query<Fields>(catalogSql)).rows[0]
  }

  async detail(section: 'articles' | 'projects', slug: string): Promise<unknown> {
    const result = await this.db.query(
      section === 'articles'
        ? `
      SELECT a.content, u.display_name AS author FROM articles a
      JOIN users u ON u.id = a.author_id WHERE a.slug = $1 AND a.status = 'published'
    `
        : `
      SELECT p.description, p.github_url, p.external_url, p.itchio_url, p.steam_url, p.youtube_url,
        p.gallery_urls, p.screenshots, p.objectives, p.genres, p.started_at, p.released_at,
        ARRAY(SELECT to_jsonb(b) FROM project_builds b WHERE b.project_id = p.id AND b.status = 'published'
          ORDER BY b.released_at DESC NULLS LAST, b.version, b.platform) AS builds
      FROM projects p WHERE p.slug = $1 AND p.status = 'published'
    `,
      [slug]
    )
    if (!result.rowCount) throw new NotFoundException()
    return result.rows[0]
  }

  async list(kind: string): Promise<unknown[]> {
    if (kind === 'articles' || kind === 'projects') {
      const article = kind === 'articles'
      return (
        await this.db.query<Fields>(`
        SELECT c.id, c.title, c.slug, c.status, c.cover, c.seo, ${
          article
            ? `c.category_id, c.series_id, c.series_order, ARRAY(
               SELECT project_id FROM article_project_links WHERE article_id = c.id
               UNION SELECT c.project_id WHERE c.project_id IS NOT NULL
             ) project_ids`
            : 'c.type, c.challenge_id, c.challenge_order, c.target, c.lifecycle, c.technologies, c.objectives, c.genres, c.started_at, c.released_at, c.screenshots'
        }
        FROM ${kind} c ORDER BY c.title, c.slug
      `)
      ).rows
    }
    const model = this.model(kind)
    const sort = kind === 'settings' ? 'id' : kind === 'builds' ? 'version, platform' : 'slug'
    return (await this.db.query<Fields>(`SELECT * FROM ${model.table} ORDER BY ${sort}`)).rows
  }

  async save(kind: string, id: string | null, body: unknown): Promise<unknown> {
    const model = this.model(kind)
    const fields = databaseFields(parse<Fields>(model.schema, body))
    const columns = fields.map(([column]) => column)
    const parameters = fields.map((_, index) => '$' + (index + 1))
    const values = fields.map(([, value]) => value)
    let sql: string
    if (kind === 'settings') {
      sql = `INSERT INTO site_settings (${columns.join(', ')}) VALUES (${parameters.join(', ')})
        ON CONFLICT (id) DO UPDATE SET ${columns.map(column => column + ' = EXCLUDED.' + column).join(', ')}`
    } else if (id) {
      sql = `UPDATE ${model.table} SET ${this.assignments(fields)} WHERE id = $${values.length + 1}`
      values.push(id)
    } else {
      sql = `INSERT INTO ${model.table} (${columns.join(', ')}) VALUES (${parameters.join(', ')})`
    }
    try {
      const result = await this.db.query<Fields>(sql + ' RETURNING *', values)
      if (!result.rowCount) throw new NotFoundException()
      return result.rows[0]
    } catch (error) {
      return databaseError(error)
    }
  }

  async remove(kind: string, id: string): Promise<void> {
    const model = this.model(kind)
    if (kind === 'settings') throw new BadRequestException('Site settings cannot be deleted')
    try {
      const result = await this.db.query<Fields>(`DELETE FROM ${model.table} WHERE id = $1`, [id])
      if (!result.rowCount) throw new NotFoundException()
    } catch (error) {
      databaseError(error)
    }
  }

  async updateMetadata(kind: 'articles' | 'projects', id: string, body: unknown): Promise<void> {
    const { projectIds, ...rest } =
      kind === 'articles'
        ? parse(articleEditorial, body)
        : { ...parse(projectEditorial, body), projectIds: undefined }
    const fields = databaseFields(rest)
    const client = await this.db.connect()
    try {
      await client.query('BEGIN')
      const result = await client.query(`SELECT id FROM ${kind} WHERE id = $1 FOR UPDATE`, [id])
      if (!result.rowCount) throw new NotFoundException()
      if (fields.length) {
        await client.query(
          `UPDATE ${kind} SET ${this.assignments(fields)} WHERE id = $${fields.length + 1}`,
          [...fields.map(([, value]) => value), id]
        )
      }
      if (projectIds) await this.replaceLinks(client, id, projectIds)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      databaseError(error)
    } finally {
      client.release()
    }
  }

  private async replaceLinks(
    client: PoolClient,
    articleId: string,
    projectIds: string[]
  ): Promise<void> {
    const additional = [...new Set(projectIds)]
    const primary = additional.shift() ?? null
    await client.query('UPDATE articles SET project_id = $1 WHERE id = $2', [primary, articleId])
    await client.query('DELETE FROM article_project_links WHERE article_id = $1', [articleId])
    await client.query(
      `INSERT INTO article_project_links (article_id, project_id)
      SELECT $1, unnest($2::uuid[])`,
      [articleId, additional]
    )
  }

  private model(kind: string): (typeof editorialModels)[keyof typeof editorialModels] {
    if (!Object.hasOwn(editorialModels, kind)) throw new NotFoundException()
    return editorialModels[kind as keyof typeof editorialModels]
  }

  private assignments(fields: Array<[string, unknown]>): string {
    return fields.map(([column], index) => column + ' = $' + (index + 1)).join(', ')
  }
}
