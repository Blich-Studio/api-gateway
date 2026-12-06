import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client, Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { PostgresClient } from '../database/postgres.module'
import { CommentsService, READER_COMMENT_LIMIT } from './comments.service'
import { ActivityService } from '../activity/activity.service'
import { ActivityQuerySchema, ActivityResponseSchema } from '../activity/dto/activity.dto'
import {
  CommentQuerySchema,
  ModerationCommentSchema,
  ModerationQuerySchema,
  ReaderCommentSchema,
} from './dto/comment.dto'

// Runs the real comment SQL against PostgreSQL 16. It needs a throwaway server:
//   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:55432/postgres
// A database of its own is created there, taken through the real migration files
// 000 to 015, and dropped afterwards. Never point this at a database you keep.
const adminUrl = process.env.TEST_DATABASE_URL
const MIGRATIONS = join(process.cwd(), 'database', 'migrations')
const SECRETS = ['@', 'guest_email', 'firebase', 'staff_user_id', 'staffUserId', 'password']

describe.skipIf(!adminUrl)('comments against PostgreSQL', () => {
  const database = `comments_it_${Date.now()}_${Math.floor(Math.random() * 1e6)}`
  let pool: Pool
  let service: CommentsService
  let seq = 0

  const sql = async <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    (await pool.query(text, params)).rows as T[]
  const migrate = async (file: string) => {
    await pool.query(readFileSync(join(MIGRATIONS, file), 'utf8'))
  }
  const files = () =>
    readdirSync(MIGRATIONS)
      .filter(file => file.endsWith('.sql'))
      .sort()

  async function user(role: 'reader' | 'writer' | 'admin', verified = true): Promise<string> {
    seq += 1
    const [row] = await sql<{ id: string }>(
      `INSERT INTO users (email, nickname, password_hash, is_verified, role)
       VALUES ($1, $2, 'not-a-hash', $3, $4) RETURNING id`,
      [`account-${seq}@example.test`, `Account ${seq}`, verified, role]
    )
    return row.id
  }
  async function reader(name: string, staffUserId: string | null = null, avatar: string | null = null) {
    seq += 1
    const [row] = await sql<{ id: string }>(
      `INSERT INTO readers (firebase_uid, display_name, avatar_url, staff_user_id)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [`firebase-uid-${seq}`, name, avatar, staffUserId]
    )
    return row.id
  }
  async function target(table: 'articles' | 'projects', status: string, authorId: string) {
    seq += 1
    // A published article needs a primary category (migration 012).
    const text =
      table === 'articles'
        ? `INSERT INTO articles (title, slug, perex, content, author_id, status, category_id)
           VALUES ('Title', $1, 'Perex', 'Body', $2, $3, (SELECT id FROM categories LIMIT 1)) RETURNING id`
        : `INSERT INTO projects (title, slug, description, author_id, status)
           VALUES ('Title', $1, 'Description', $2, $3) RETURNING id`
    const [row] = await sql<{ id: string }>(text, [`slug-${seq}`, authorId, status])
    return row.id
  }
  const body = (input: Record<string, unknown>) => ReaderCommentSchema.parse(input)
  const list = (articleId: string, page = 1, limit = 20) =>
    service.findAll(CommentQuerySchema.parse({ articleId, status: 'approved', page, limit }))
  const stored = (id: string) =>
    sql<Record<string, unknown>>('SELECT * FROM comments WHERE id = $1', [id]).then(rows => rows[0])

  let author: string
  let article: string
  let project: string

  beforeAll(async () => {
    const admin = new Client({ connectionString: adminUrl })
    await admin.connect()
    await admin.query(`CREATE DATABASE ${database}`)
    await admin.end()
    const url = new URL(adminUrl as string)
    url.pathname = '/' + database
    pool = new Pool({ connectionString: url.toString(), max: 4 })
    service = new CommentsService(pool as unknown as PostgresClient)
  }, 60_000)

  afterAll(async () => {
    await pool?.end()
    const admin = new Client({ connectionString: adminUrl })
    await admin.connect()
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`)
    await admin.end()
  })

  describe('migration 015 on a database that already holds comments', () => {
    let before: Record<string, unknown>[]
    const snapshot = () =>
      sql(
        `SELECT id, content, user_id, guest_name, guest_email, article_id, project_id, parent_id,
                status, likes_count, created_at, updated_at FROM comments ORDER BY id`
      )
    const constraints = () =>
      sql<{ conname: string; convalidated: boolean }>(
        `SELECT conname, convalidated FROM pg_constraint
         WHERE conrelid = 'comments'::regclass AND conname LIKE 'comments%author%' ORDER BY conname`
      )

    it('takes the real history to 014 and holds account and guest comments of every status', async () => {
      const history = files()
      expect(history.at(-1)).toBe('015_reader_comments.sql')
      for (const file of history.slice(0, -1)) await migrate(file)

      await pool.query(`INSERT INTO categories (name, slug, description) VALUES ('Notes', 'notes', 'Notes')`)
      author = await user('writer')
      article = await target('articles', 'published', author)
      project = await target('projects', 'published', author)
      for (const status of ['pending', 'approved', 'rejected', 'spam']) {
        const [top] = await sql<{ id: string }>(
          `INSERT INTO comments (content, user_id, article_id, status) VALUES ('account', $1, $2, $3) RETURNING id`,
          [author, article, status]
        )
        const [guest] = await sql<{ id: string }>(
          `INSERT INTO comments (content, guest_name, guest_email, project_id, status)
           VALUES ('guest', 'Guest', 'guest@example.test', $1, $2) RETURNING id`,
          [project, status]
        )
        await pool.query(
          `INSERT INTO comments (content, guest_name, guest_email, article_id, parent_id, status)
           VALUES ('guest reply', 'Guest', 'guest@example.test', $1, $2, $3)`,
          [article, top.id, status]
        )
        await pool.query(
          `INSERT INTO comments (content, user_id, project_id, parent_id, status)
           VALUES ('account reply', $1, $2, $3, $4)`,
          [author, project, guest.id, status]
        )
      }
      before = await snapshot()
      expect(before).toHaveLength(16)
      expect(await constraints()).toEqual([{ conname: 'comments_author_check', convalidated: true }])
    })

    it('applies, keeps every row unchanged, and changes nothing when run again', async () => {
      await migrate('015_reader_comments.sql')
      expect(await snapshot()).toEqual(before)
      expect(await constraints()).toEqual([
        { conname: 'comments_one_author_check', convalidated: true },
      ])
      expect(await sql('SELECT 1 FROM comments WHERE reader_id IS NOT NULL')).toEqual([])

      await migrate('015_reader_comments.sql')
      expect(await snapshot()).toEqual(before)
      expect(await constraints()).toEqual([
        { conname: 'comments_one_author_check', convalidated: true },
      ])
    })

    it('refuses a comment with two authors, a half guest, or no author', async () => {
      const someone = await reader('Constraint Reader')
      const attempts: [string, unknown[]][] = [
        ['user_id, reader_id', [author, someone]],
        ['user_id, guest_name, guest_email', [author, 'Guest', 'guest@example.test']],
        ['reader_id, guest_name, guest_email', [someone, 'Guest', 'guest@example.test']],
        ['reader_id, guest_name', [someone, 'Guest']],
        ['guest_name', ['Guest']],
        ['guest_email', ['guest@example.test']],
        ['', []],
      ]
      for (const [columns, values] of attempts) {
        const names = ['content', 'article_id', ...columns.split(', ').filter(Boolean)]
        const marks = names.map((_name, index) => `$${index + 1}`).join(', ')
        await expect(
          pool.query(`INSERT INTO comments (${names.join(', ')}) VALUES (${marks})`, [
            'refused',
            article,
            ...values,
          ]),
          columns || 'no author'
        ).rejects.toMatchObject({ code: '23514', constraint: 'comments_one_author_check' })
      }
      await pool.query('DELETE FROM comments')
    })
  })

  describe('a reader comments and replies', () => {
    let ada: string

    it('stores a comment as approved under the reader id and shows it first on page one', async () => {
      ada = await reader('Ada Reader', null, 'https://img.example/ada.png')
      const older = await service.createForReader(ada, body({ content: 'Older', articleId: article }))
      const comment = await service.createForReader(
        ada,
        body({ content: '  First words  ', articleId: article })
      )

      expect(comment).toMatchObject({
        content: 'First words',
        status: 'approved',
        userId: null,
        articleId: article,
        projectId: null,
        parentId: null,
        replies: [],
        user: {
          id: ada,
          displayName: 'Ada Reader',
          avatarUrl: 'https://img.example/ada.png',
          isStaff: false,
        },
      })
      expect(await stored(comment.id)).toMatchObject({
        reader_id: ada,
        user_id: null,
        guest_name: null,
        guest_email: null,
        status: 'approved',
      })
      const page = await list(article)
      expect(page.data.map(entry => entry.id)).toEqual([comment.id, older.id])

      const onProject = await service.createForReader(
        ada,
        body({ content: 'On a project', projectId: project })
      )
      expect(onProject).toMatchObject({ projectId: project, articleId: null, status: 'approved' })
    })

    it('stores replies under their comment, oldest first', async () => {
      const top = await service.createForReader(ada, body({ content: 'Top', articleId: article }))
      const first = await service.createForReader(
        ada,
        body({ content: 'Reply one', articleId: article, parentId: top.id })
      )
      const second = await service.createForReader(
        ada,
        body({ content: 'Reply two', articleId: article, parentId: top.id })
      )
      expect(first.parentId).toBe(top.id)

      const page = await list(article)
      expect(page.data[0].id).toBe(top.id)
      expect(page.data[0].replies?.map(reply => reply.id)).toEqual([first.id, second.id])
      expect(page.data.some(entry => entry.id === first.id)).toBe(false)
    })

    it('refuses a reply to a reply, to a comment elsewhere, and to one not approved or missing', async () => {
      const fresh = await reader('Reply Reader')
      const top = await service.createForReader(fresh, body({ content: 'Top', articleId: article }))
      const reply = await service.createForReader(
        fresh,
        body({ content: 'Reply', articleId: article, parentId: top.id })
      )
      const elsewhere = await service.createForReader(
        fresh,
        body({ content: 'Elsewhere', projectId: project })
      )
      const otherArticle = await target('articles', 'published', author)
      const [pending] = await sql<{ id: string }>(
        `INSERT INTO comments (content, guest_name, guest_email, article_id, status)
         VALUES ('held', 'Guest', 'guest@example.test', $1, 'pending') RETURNING id`,
        [article]
      )
      const count = async () => (await sql<{ n: number }>('SELECT count(*)::int AS n FROM comments'))[0].n
      const before = await count()

      const refused: Record<string, unknown>[] = [
        { articleId: article, parentId: reply.id },
        { articleId: article, parentId: elsewhere.id },
        { articleId: otherArticle, parentId: top.id },
        { projectId: project, parentId: top.id },
        { articleId: article, parentId: pending.id },
        { articleId: article, parentId: '00000000-0000-4000-8000-000000000000' },
      ]
      for (const input of refused) {
        await expect(
          service.createForReader(fresh, body({ content: 'Nope', ...input })),
          JSON.stringify(input)
        ).rejects.toMatchObject({ code: 'COMMENT_PARENT_INVALID', status: 400 })
      }
      expect(await count()).toBe(before)
    })

    it('applies the same one-level rule to a CMS account', async () => {
      const top = await service.create({ content: 'Staff top', articleId: article }, author)
      const reply = await service.create(
        { content: 'Staff reply', articleId: article, parentId: top.id },
        author
      )
      await expect(
        service.create({ content: 'Too deep', articleId: article, parentId: reply.id }, author)
      ).rejects.toMatchObject({ status: 400 })
    })

    it('refuses a target that is not published or does not exist, with no author exception', async () => {
      const fresh = await reader('Draft Reader')
      const targets = [
        { articleId: await target('articles', 'draft', author) },
        { articleId: await target('articles', 'archived', author) },
        { projectId: await target('projects', 'draft', author) },
        { projectId: await target('projects', 'archived', author) },
        { articleId: '00000000-0000-4000-8000-000000000000' },
        { projectId: article },
      ]
      for (const input of targets) {
        await expect(
          service.createForReader(fresh, body({ content: 'Nope', ...input })),
          JSON.stringify(input)
        ).rejects.toMatchObject({ code: 'COMMENT_TARGET_NOT_FOUND', status: 404 })
      }
      expect(await sql('SELECT 1 FROM comments WHERE reader_id = $1', [fresh])).toEqual([])
    })

    it('refuses the ninth write in a minute for one reader while another reader still posts', async () => {
      const busy = await reader('Busy Reader')
      const calm = await reader('Calm Reader')
      const top = await service.createForReader(busy, body({ content: 'One', articleId: article }))
      for (let n = 2; n <= READER_COMMENT_LIMIT; n += 1) {
        // Comments and replies count together.
        const input = n % 2 ? { articleId: article } : { articleId: article, parentId: top.id }
        await service.createForReader(busy, body({ content: `Write ${n}`, ...input }))
      }

      const refusal = await service
        .createForReader(busy, body({ content: 'Ninth', articleId: article }))
        .catch((error: unknown) => error as { code: string; status: number; retryAfterSeconds: number })
      expect(refusal).toMatchObject({ code: 'READER_COMMENT_RATE_LIMITED', status: 429 })
      const wait = (refusal as { retryAfterSeconds: number }).retryAfterSeconds
      expect(wait).toBeGreaterThanOrEqual(1)
      expect(wait).toBeLessThanOrEqual(60)
      expect(await sql('SELECT 1 FROM comments WHERE reader_id = $1', [busy])).toHaveLength(
        READER_COMMENT_LIMIT
      )

      await expect(
        service.createForReader(calm, body({ content: 'Unaffected', articleId: article }))
      ).resolves.toMatchObject({ status: 'approved' })

      // Once the oldest write is more than a minute old, the reader may post again.
      await pool.query(
        `UPDATE comments SET created_at = now() - interval '61 seconds'
         WHERE id = $1`,
        [top.id]
      )
      await expect(
        service.createForReader(busy, body({ content: 'After the wait', articleId: article }))
      ).resolves.toMatchObject({ status: 'approved' })
    })
  })

  describe('a reader changes their own comments', () => {
    const NOT_FOUND = { code: 'COMMENT_NOT_FOUND', status: 404 }
    const snapshot = (ids: string[]) =>
      sql('SELECT * FROM comments WHERE id = ANY($1) ORDER BY id', [ids])
    const ids = async (page: string) =>
      (await sql<{ content: string }>('SELECT content FROM comments WHERE article_id = $1 ORDER BY created_at, content', [page])).map(row => row.content)

    it('edits a comment and a reply: only the text and updated_at differ afterwards', async () => {
      const page = await target('articles', 'published', author)
      const ada = await reader('Editing Reader')
      const top = await service.createForReader(ada, body({ content: 'Top', articleId: page }))
      const reply = await service.createForReader(ada, body({ content: 'Reply', articleId: page, parentId: top.id }))
      // An earlier moment, so the trigger's new updated_at is seen to differ.
      await pool.query(
        `UPDATE comments SET created_at = now() - interval '2 hours' WHERE id = ANY($1)`,
        [[top.id, reply.id]]
      )
      await pool.query(`ALTER TABLE comments DISABLE TRIGGER update_comments_updated_at`)
      await pool.query(`UPDATE comments SET updated_at = created_at WHERE id = ANY($1)`, [[top.id, reply.id]])
      await pool.query(`ALTER TABLE comments ENABLE TRIGGER update_comments_updated_at`)

      for (const [comment, text] of [[top, 'Top, corrected'], [reply, 'Reply, corrected']] as const) {
        const before = await stored(comment.id)
        const edited = await service.updateForReader(ada, comment.id, text)
        const after = await stored(comment.id)

        expect(edited).toMatchObject({ id: comment.id, content: text, status: 'approved', parentId: comment.parentId, user: { id: ada } })
        expect(new Date(edited.updatedAt).getTime()).toBeGreaterThan(new Date(edited.createdAt).getTime())
        const changed = Object.keys(before).filter(
          key => JSON.stringify(before[key]) !== JSON.stringify(after[key])
        )
        expect(changed.sort()).toEqual(['content', 'updated_at'])
        expect(after).toMatchObject({ content: text, status: 'approved', reader_id: ada })
      }
      const shown = await list(page)
      expect(shown.data.map(entry => entry.content)).toEqual(['Top, corrected'])
      expect(shown.data[0].replies?.map(entry => entry.content)).toEqual(['Reply, corrected'])
    })

    it('deletes a reply alone, and a comment with every reply under it', async () => {
      const page = await target('articles', 'published', author)
      const ada = await reader('Deleting Reader')
      const other = await reader('Other Reader')
      const top = await service.createForReader(ada, body({ content: 'top', articleId: page }))
      const kept = await service.createForReader(other, body({ content: 'kept', articleId: page }))
      await service.createForReader(other, body({ content: 'under top, by another', articleId: page, parentId: top.id }))
      await pool.query(
        `INSERT INTO comments (content, guest_name, guest_email, article_id, parent_id, status)
         VALUES ('under top, by a guest', 'Guest', 'guest@example.test', $1, $2, 'approved')`,
        [page, top.id]
      )
      await service.createForReader(other, body({ content: 'under kept', articleId: page, parentId: kept.id }))
      const ownReply = await service.createForReader(ada, body({ content: 'own reply under kept', articleId: page, parentId: kept.id }))

      await service.deleteForReader(ada, ownReply.id)
      expect((await ids(page)).sort()).toEqual([
        'kept',
        'top',
        'under kept',
        'under top, by a guest',
        'under top, by another',
      ])

      await service.deleteForReader(ada, top.id)
      expect((await ids(page)).sort()).toEqual(['kept', 'under kept'])
      await expect(service.deleteForReader(ada, top.id)).rejects.toMatchObject(NOT_FOUND)
      await expect(service.updateForReader(ada, top.id, 'Late')).rejects.toMatchObject(NOT_FOUND)
    })

    it("leaves another reader's, a guest's and an account's comment untouched", async () => {
      const page = await target('articles', 'published', author)
      const ada = await reader('Reaching Reader')
      const other = await reader('Owner Reader')
      const theirs = await service.createForReader(other, body({ content: 'theirs', articleId: page }))
      const account = await service.create({ content: 'account', articleId: page }, author)
      const [guest] = await sql<{ id: string }>(
        `INSERT INTO comments (content, guest_name, guest_email, article_id, status)
         VALUES ('guest', 'Guest', 'guest@example.test', $1, 'approved') RETURNING id`,
        [page]
      )
      const all = [theirs.id, account.id, guest.id]
      const before = await snapshot(all)

      for (const id of [...all, '00000000-0000-4000-8000-000000000000']) {
        await expect(service.updateForReader(ada, id, 'Taken over'), id).rejects.toMatchObject(NOT_FOUND)
        await expect(service.deleteForReader(ada, id), id).rejects.toMatchObject(NOT_FOUND)
      }
      // A reader id equal to an account id does not open the account's comment either.
      await expect(service.updateForReader(author, account.id, 'Taken over')).rejects.toMatchObject(NOT_FOUND)
      await expect(service.deleteForReader(author, account.id)).rejects.toMatchObject(NOT_FOUND)
      expect(await snapshot(all)).toEqual(before)
    })

    it('leaves a comment of their own that is not approved, or whose page is no longer published', async () => {
      const page = await target('articles', 'published', author)
      const hidden = await target('articles', 'published', author)
      const ada = await reader('Moderated Reader')
      const held: string[] = []
      for (const status of ['pending', 'rejected', 'spam']) {
        const comment = await service.createForReader(ada, body({ content: status, articleId: page }))
        await pool.query('UPDATE comments SET status = $1 WHERE id = $2', [status, comment.id])
        held.push(comment.id)
      }
      const before = await snapshot(held)
      for (const id of held) {
        await expect(service.updateForReader(ada, id, 'Reworded'), id).rejects.toMatchObject(NOT_FOUND)
        await expect(service.deleteForReader(ada, id), id).rejects.toMatchObject(NOT_FOUND)
      }
      expect(await snapshot(held)).toEqual(before)

      // An approved comment on a page taken down: not editable (it is not shown), still removable.
      const onHidden = await service.createForReader(ada, body({ content: 'on hidden', articleId: hidden }))
      await pool.query(`UPDATE articles SET status = 'draft' WHERE id = $1`, [hidden])
      await expect(service.updateForReader(ada, onHidden.id, 'Reworded')).rejects.toMatchObject(NOT_FOUND)
      expect((await stored(onHidden.id)).content).toBe('on hidden')
      await service.deleteForReader(ada, onHidden.id)
      expect(await stored(onHidden.id)).toBeUndefined()
    })

    it('knows the reader by id alone: a second session of the same reader edits and deletes', async () => {
      const page = await target('articles', 'published', author)
      const ada = await reader('Two Device Reader')
      for (const token of ['hash-laptop', 'hash-phone']) {
        await pool.query(
          `INSERT INTO reader_sessions (reader_id, refresh_token_hash, expires_at)
           VALUES ($1, $2, now() + interval '30 days')`,
          [ada, `${token}-${ada}`]
        )
      }
      const own = await service.createForReader(ada, body({ content: 'From the laptop', articleId: page }))
      // Another instance of the gateway, as the second device may reach.
      const elsewhere = new CommentsService(pool as unknown as PostgresClient)
      await expect(elsewhere.updateForReader(ada, own.id, 'From the phone')).resolves.toMatchObject({ content: 'From the phone' })
      await elsewhere.deleteForReader(ada, own.id)
      expect(await stored(own.id)).toBeUndefined()
      expect(await sql('SELECT 1 FROM reader_sessions WHERE reader_id = $1', [ada])).toHaveLength(2)
    })
  })

  describe('the author of a comment', () => {
    let page: string
    const authors = async () => {
      const result = await list(page)
      return Object.fromEntries(result.data.map(entry => [entry.content, entry.user]))
    }

    it('marks staff readers and writer or admin accounts, and nobody else', async () => {
      page = await target('articles', 'published', author)
      const admin = await user('admin')
      const readerAccount = await user('reader')
      const unverified = await user('writer', false)
      const staffReader = await reader('Staff Reader', admin)
      const linkedToReaderRole = await reader('Linked To Reader Role', readerAccount)
      const linkedToUnverified = await reader('Linked To Unverified', unverified)
      const plain = await reader('Plain Reader')

      await service.createForReader(staffReader, body({ content: 'staff reader', articleId: page }))
      await service.createForReader(linkedToReaderRole, body({ content: 'reader role link', articleId: page }))
      await service.createForReader(linkedToUnverified, body({ content: 'unverified link', articleId: page }))
      await service.createForReader(plain, body({ content: 'plain reader', articleId: page }))
      await service.create({ content: 'writer account', articleId: page }, author)
      await service.create({ content: 'admin account', articleId: page }, admin)
      await pool.query(
        `INSERT INTO comments (content, user_id, article_id, status) VALUES
           ('reader account', $1, $3, 'approved'), ('unverified account', $2, $3, 'approved')`,
        [readerAccount, unverified, page]
      )
      const [guest] = await sql<{ id: string }>(
        `INSERT INTO comments (content, guest_name, guest_email, article_id, status)
         VALUES ('guest', 'Guest Name', 'private-guest@example.test', $1, 'approved') RETURNING id`,
        [page]
      )

      const shown = await authors()
      expect(shown['staff reader']).toEqual({
        id: staffReader,
        displayName: 'Staff Reader',
        avatarUrl: null,
        isStaff: true,
      })
      expect(shown['writer account']).toMatchObject({ id: author, isStaff: true })
      expect(shown['admin account']).toMatchObject({ id: admin, isStaff: true })
      for (const content of ['reader role link', 'unverified link', 'plain reader', 'reader account', 'unverified account']) {
        expect(shown[content], content).toMatchObject({ isStaff: false })
      }
      expect(shown.guest).toEqual({
        id: guest.id,
        displayName: 'Guest Name',
        avatarUrl: null,
        isStaff: false,
      })

      // Demoted, then unverified, then deleted: each takes effect on the next read.
      await pool.query(`UPDATE users SET role = 'reader' WHERE id = $1`, [admin])
      expect((await authors())['staff reader'].isStaff).toBe(false)
      expect((await authors())['admin account'].isStaff).toBe(false)
      await pool.query(`UPDATE users SET role = 'admin', is_verified = false WHERE id = $1`, [admin])
      expect((await authors())['staff reader'].isStaff).toBe(false)
      await pool.query(`UPDATE users SET is_verified = true WHERE id = $1`, [admin])
      expect((await authors())['staff reader'].isStaff).toBe(true)

      await pool.query('DELETE FROM users WHERE id = $1', [admin])
      const after = await authors()
      expect(after['staff reader']).toMatchObject({ id: staffReader, isStaff: false })
      expect(after['admin account']).toBeUndefined()
    })

    it('never carries an email, a Firebase id or the staff link in any response', async () => {
      const result = await list(page)
      const one = await service.findById(result.data[0].id)
      const text = JSON.stringify([result, one])
      for (const secret of SECRETS) expect(text, secret).not.toContain(secret)
      for (const entry of [...result.data, ...result.data.flatMap(item => item.replies ?? []), one]) {
        expect(Object.keys(entry.user).sort()).toEqual(['avatarUrl', 'displayName', 'id', 'isStaff'])
      }
    })

    it('removes a deleted reader\'s comments and the replies under them, and nothing else', async () => {
      const leaving = await reader('Leaving Reader')
      const staying = await reader('Staying Reader')
      const gone = await service.createForReader(leaving, body({ content: 'gone', articleId: page }))
      const kept = await service.createForReader(staying, body({ content: 'kept', articleId: page }))
      const under = await service.createForReader(
        staying,
        body({ content: 'under gone', articleId: page, parentId: gone.id })
      )
      const elsewhere = await service.createForReader(
        leaving,
        body({ content: 'gone reply', articleId: page, parentId: kept.id })
      )

      await pool.query('DELETE FROM readers WHERE id = $1', [leaving])
      const left = await sql<{ id: string }>('SELECT id FROM comments WHERE id = ANY($1)', [
        [gone.id, kept.id, under.id, elsewhere.id],
      ])
      expect(left.map(row => row.id)).toEqual([kept.id])
    })

    it('keeps paging at the size asked for, newest first', async () => {
      const many = await target('articles', 'published', author)
      for (let n = 1; n <= 21; n += 1) {
        await pool.query(
          `INSERT INTO comments (content, guest_name, guest_email, article_id, status, created_at)
           VALUES ($1, 'Guest', 'guest@example.test', $2, 'approved', now() - make_interval(mins => $3))`,
          [`c${n}`, many, n]
        )
      }
      const first = await list(many)
      expect(first.meta).toMatchObject({ total: 21, totalPages: 2, hasNext: true })
      expect(first.data).toHaveLength(20)
      expect(first.data[0].content).toBe('c1')
      const second = await list(many, 2)
      expect(second.data.map(entry => entry.content)).toEqual(['c21'])
    })
  })

  describe('the admin moderation list and the activity feed', () => {
    const moderation = (input: Record<string, unknown> = {}) =>
      service.findForModeration(ModerationQuerySchema.parse(input))
    let activity: ActivityService
    let admin: string
    let spot: string
    let ids: Record<string, string>

    it('lists every comment and reply flat, newest first, each with its author kind, name and avatar', async () => {
      await pool.query('DELETE FROM comments')
      activity = new ActivityService(pool as unknown as PostgresClient)
      admin = await user('admin')
      await pool.query(
        `UPDATE users SET display_name = 'Admin Name', avatar_url = 'https://img.example/admin.png' WHERE id = $1`,
        [admin]
      )
      const plain = await reader('Plain Reader', null, 'https://img.example/plain.png')
      const staffReader = await reader('Staff Reader', admin)
      spot = await target('articles', 'published', author)
      const draft = await target('articles', 'draft', author)

      // Oldest first; `minutes` ago keeps the order certain.
      const add = async (minutes: number, columns: string, values: unknown[], status = 'approved') => {
        const names = ['content', 'status', 'created_at', ...columns.split(', ')]
        const marks = values.map((_value, index) => `$${index + 4}`)
        const [row] = await sql<{ id: string }>(
          `INSERT INTO comments (${names.join(', ')})
           VALUES ($1, $2, now() - make_interval(mins => $3), ${marks.join(', ')}) RETURNING id`,
          [`m${minutes}`, status, minutes, ...values]
        )
        return row.id
      }
      const top = await add(9, 'reader_id, article_id', [plain, spot])
      ids = {
        top,
        staffReply: await add(8, 'reader_id, article_id, parent_id', [staffReader, spot, top]),
        guest: await add(7, 'guest_name, guest_email, project_id', ['Guest Name', 'private-guest@example.test', project], 'pending'),
        accountReply: await add(6, 'user_id, article_id, parent_id', [admin, spot, top], 'rejected'),
        onDraft: await add(5, 'user_id, article_id', [author, draft]),
        guestSpam: await add(4, 'guest_name, guest_email, article_id', ['Spammer', 'spam@example.test', spot], 'spam'),
        readerReply: await add(3, 'reader_id, article_id, parent_id', [plain, spot, top]),
      }

      const all = await moderation()
      expect(all.data.map(row => row.id)).toEqual([
        ids.readerReply,
        ids.guestSpam,
        ids.onDraft,
        ids.accountReply,
        ids.guest,
        ids.staffReply,
        ids.top,
      ])
      expect(all.meta).toEqual({ page: 1, limit: 20, total: 7, totalPages: 1, hasNext: false, hasPrev: false })
      for (const row of all.data) expect(ModerationCommentSchema.parse(row)).toEqual(row)

      const byId = Object.fromEntries(all.data.map(row => [row.id, row]))
      expect(byId[ids.top]).toMatchObject({
        status: 'approved',
        parentId: null,
        articleId: spot,
        projectId: null,
        author: { kind: 'reader', displayName: 'Plain Reader', avatarUrl: 'https://img.example/plain.png', isStaff: false },
      })
      expect(byId[ids.staffReply]).toMatchObject({
        parentId: top,
        author: { kind: 'reader', displayName: 'Staff Reader', avatarUrl: null, isStaff: true },
      })
      expect(byId[ids.guest]).toMatchObject({
        status: 'pending',
        articleId: null,
        projectId: project,
        author: { kind: 'guest', displayName: 'Guest Name', avatarUrl: null, isStaff: false },
      })
      expect(byId[ids.accountReply]).toMatchObject({
        status: 'rejected',
        parentId: top,
        author: { kind: 'account', displayName: 'Admin Name', avatarUrl: 'https://img.example/admin.png', isStaff: true },
      })
      expect(byId[ids.onDraft].author).toMatchObject({ kind: 'account', isStaff: true })

      const text = JSON.stringify(all)
      for (const secret of [...SECRETS, admin, plain, staffReader]) expect(text, secret).not.toContain(secret)
    })

    it('filters by status and pages with a total that matches', async () => {
      expect((await moderation({ status: 'approved' })).data.map(row => row.id)).toEqual([
        ids.readerReply,
        ids.onDraft,
        ids.staffReply,
        ids.top,
      ])
      expect((await moderation({ status: 'pending' })).data.map(row => row.id)).toEqual([ids.guest])
      expect((await moderation({ status: 'rejected' })).data.map(row => row.id)).toEqual([ids.accountReply])
      expect((await moderation({ status: 'spam' })).data.map(row => row.id)).toEqual([ids.guestSpam])

      const second = await moderation({ status: 'approved', page: 2, limit: 3 })
      expect(second.data.map(row => row.id)).toEqual([ids.top])
      expect(second.meta).toEqual({ page: 2, limit: 3, total: 4, totalPages: 2, hasNext: false, hasPrev: true })
    })

    it('takes a rejected or spam reply off the public list and keeps it in the moderation list', async () => {
      const shown = async () => (await list(spot)).data.flatMap(entry => [entry.id, ...(entry.replies ?? []).map(reply => reply.id)])
      expect(await shown()).toEqual([ids.top, ids.staffReply, ids.readerReply])

      await service.update(ids.readerReply, { status: 'rejected' }, admin, true)
      await service.update(ids.staffReply, { status: 'spam' }, admin, true)
      expect(await shown()).toEqual([ids.top])
      expect((await moderation({ status: 'rejected' })).data.map(row => row.id)).toEqual([ids.readerReply, ids.accountReply])
      expect((await moderation({ status: 'spam' })).data.map(row => row.id)).toEqual([ids.guestSpam, ids.staffReply])

      // A non-admin's attempt changes nothing.
      await expect(service.update(ids.top, { status: 'spam' }, author, false)).rejects.toMatchObject({ status: 403 })
      expect((await stored(ids.top)).status).toBe('approved')

      // The parent taken down: its approved reply is still there to moderate.
      await service.update(ids.staffReply, { status: 'approved' }, admin, true)
      await service.update(ids.top, { status: 'rejected' }, admin, true)
      expect(await shown()).toEqual([])
      expect((await moderation({ status: 'approved' })).data.map(row => row.id)).toEqual([ids.onDraft, ids.staffReply])
      await service.update(ids.top, { status: 'approved' }, admin, true)
      await service.update(ids.readerReply, { status: 'approved' }, admin, true)
    })

    it('shows reader, guest and account comments in the activity feed, with a total that matches the rows', async () => {
      const feed = await activity.getActivityFeed(ActivityQuerySchema.parse({ type: 'comment_created', limit: 100 }))
      // Every comment but the spam one, newest first.
      expect(feed.data.map(entry => entry.id)).toEqual([
        ids.readerReply,
        ids.onDraft,
        ids.accountReply,
        ids.guest,
        ids.staffReply,
        ids.top,
      ])
      expect(feed.meta.total).toBe(feed.data.length)
      for (const entry of feed.data) expect(() => ActivityResponseSchema.parse(entry)).not.toThrow()

      const byId = Object.fromEntries(feed.data.map(entry => [entry.id, entry]))
      expect(byId[ids.top]).toMatchObject({
        message: 'Plain Reader commented on "Title"',
        actor: { displayName: 'Plain Reader', avatarUrl: 'https://img.example/plain.png' },
        target: { type: 'article', id: spot },
      })
      expect(byId[ids.guest]).toMatchObject({
        actor: { id: ids.guest, displayName: 'Guest Name', avatarUrl: null },
        target: { type: 'project', id: project },
      })
      expect(byId[ids.accountReply].actor).toEqual({
        id: admin,
        displayName: 'Admin Name',
        avatarUrl: 'https://img.example/admin.png',
      })

      // The whole feed, read page by page, has as many rows as its total says.
      let rows = 0
      let pageNo = 1
      let total = -1
      for (;;) {
        const part = await activity.getActivityFeed(ActivityQuerySchema.parse({ page: pageNo, limit: 100 }))
        total = part.meta.total
        rows += part.data.length
        if (!part.meta.hasNext) break
        pageNo += 1
      }
      expect(rows).toBe(total)
      expect(JSON.stringify(feed)).not.toMatch(/@|guest_email|firebase|staff_user_id|password/)
    })

    it('shows them in the recent comments too, a guest by name without an avatar, and no email', async () => {
      const recent = await activity.getRecentComments(50)
      expect(recent.map(entry => entry.id)).toEqual([
        ids.readerReply,
        ids.guestSpam,
        ids.onDraft,
        ids.accountReply,
        ids.guest,
        ids.staffReply,
        ids.top,
      ])
      const byId = Object.fromEntries(recent.map(entry => [entry.id as string, entry]))
      expect(byId[ids.top]).toMatchObject({
        status: 'approved',
        user: { displayName: 'Plain Reader', avatarUrl: 'https://img.example/plain.png' },
        targetTitle: 'Title',
        targetType: 'article',
      })
      expect(byId[ids.guest]).toMatchObject({
        status: 'pending',
        user: { id: ids.guest, displayName: 'Guest Name', avatarUrl: null },
        targetType: 'project',
      })
      expect(byId[ids.accountReply].user).toEqual({
        id: admin,
        displayName: 'Admin Name',
        avatarUrl: 'https://img.example/admin.png',
      })
      for (const entry of recent) expect(Object.keys(entry.user).sort()).toEqual(['avatarUrl', 'displayName', 'id'])
      expect(JSON.stringify(recent)).not.toMatch(/@|guest_email|firebase|staff_user_id|password/)
    })
  })
})
