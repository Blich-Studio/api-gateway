import { randomUUID } from 'node:crypto'
import type { FakeReaderDb } from './fake-reader-db'

export interface CommentRecord {
  id: string
  content: string
  user_id: string | null
  reader_id: string | null
  guest_name: string | null
  guest_email: string | null
  article_id: string | null
  project_id: string | null
  parent_id: string | null
  status: 'pending' | 'approved' | 'rejected' | 'spam'
  created_at: Date
}

type Rows = Array<Record<string, unknown>>

/**
 * In-memory stand-in for the comment queries, layered on FakeReaderDb through its
 * `fallback`, for HTTP specs. It models the rules the SQL states (published
 * targets only, one-level replies, the per-reader limit, who is staff now); it
 * does not run the SQL. The statements themselves are run against PostgreSQL by
 * `comments.integration.spec.ts`.
 * Note: every author row it returns also carries the private columns
 * (`guest_email`, `firebase_uid`, `staff_user_id`, the account email), as a
 * careless `SELECT *` would. A response that shows any of them fails the spec.
 */
export class FakeCommentDb {
  comments: CommentRecord[] = []
  /** Ids of published articles and projects; anything else is a draft or unknown. */
  published = { articles: new Set<string>(), projects: new Set<string>() }
  private ticks = 0

  constructor(private readonly db: FakeReaderDb) {
    db.fallback = (sql, params) => this.answer(sql, params)
  }

  reset(): void {
    this.comments = []
    this.published = { articles: new Set(), projects: new Set() }
    this.db.fallback = (sql, params) => this.answer(sql, params)
  }

  add(comment: Partial<CommentRecord> & { content: string }): CommentRecord {
    const record: CommentRecord = {
      id: randomUUID(),
      user_id: null,
      reader_id: null,
      guest_name: null,
      guest_email: null,
      article_id: null,
      project_id: null,
      parent_id: null,
      status: 'approved',
      // Later comments are later, even within one millisecond of the test.
      created_at: new Date(this.db.clock + (this.ticks += 1)),
      ...comment,
    }
    this.comments.push(record)
    return record
  }

  /** Deletes a reader as PostgreSQL would: comments cascade, and replies under them. */
  deleteReader(id: string): void {
    this.db.readers = this.db.readers.filter(reader => reader.id !== id)
    const gone = new Set(
      this.comments.filter(entry => entry.reader_id === id).map(entry => entry.id)
    )
    this.comments = this.comments.filter(
      entry => !gone.has(entry.id) && !(entry.parent_id && gone.has(entry.parent_id))
    )
  }

  private account(id: unknown) {
    return this.db.users.find(user => user.id === id)
  }

  private isStaffAccount(id: unknown): boolean {
    const user = this.account(id)
    return !!user && user.is_verified && (user.role === 'writer' || user.role === 'admin')
  }

  private targetPublished(comment: CommentRecord): boolean {
    return comment.article_id
      ? this.published.articles.has(comment.article_id)
      : this.published.projects.has(comment.project_id ?? '')
  }

  // commentVisibility: approved on a published target, or anything for a verified admin.
  private visible(comment: CommentRecord, viewer: unknown): boolean {
    const admin = this.account(viewer)
    if (admin?.is_verified && admin.role === 'admin') return true
    return comment.status === 'approved' && this.targetPublished(comment)
  }

  private row(comment: CommentRecord): Record<string, unknown> {
    const reader = this.db.readers.find(entry => entry.id === comment.reader_id)
    const user = this.account(comment.user_id)
    return {
      ...comment,
      likes_count: 0,
      updated_at: comment.created_at,
      author_name: comment.guest_name ?? reader?.display_name ?? user?.display_name ?? 'User',
      author_avatar_url: reader?.avatar_url ?? user?.avatar_url ?? null,
      author_is_staff:
        (!!reader && this.isStaffAccount(reader.staff_user_id)) ||
        this.isStaffAccount(comment.user_id),
      // Private columns a response must never show.
      firebase_uid: reader?.firebase_uid,
      staff_user_id: reader?.staff_user_id,
      email: user?.email,
    }
  }

  private answer(sql: string, params: unknown[]): Rows {
    const text = sql.trimStart()

    if (text.startsWith('SELECT role FROM users')) {
      const user = this.account(params[0])
      if (!user || (sql.includes('is_verified = true') && !user.is_verified)) return []
      return [{ role: user.role }]
    }
    if (sql.includes('FROM likes')) return []

    if (sql.includes('AS recent')) {
      const [readerId, seconds] = params as [string, number]
      const since = this.db.clock - seconds * 1000
      const recent = this.comments.filter(
        entry => entry.reader_id === readerId && entry.created_at.getTime() > since
      )
      const oldest = Math.min(...recent.map(entry => entry.created_at.getTime()))
      return [
        {
          recent: recent.length,
          wait_seconds: recent.length
            ? Math.ceil((oldest + seconds * 1000 - this.db.clock) / 1000)
            : null,
        },
      ]
    }

    if (text.startsWith('INSERT INTO comments (content, reader_id')) {
      const [content, readerId, targetId, parentId] = params as [
        string,
        string,
        string,
        string | null,
      ]
      const table = sql.includes('FROM articles t') ? 'articles' : 'projects'
      const column = table === 'articles' ? 'article_id' : 'project_id'
      if (!this.published[table].has(targetId)) return []
      if (parentId) {
        const parent = this.comments.find(entry => entry.id === parentId)
        if (
          !parent ||
          parent.parent_id ||
          parent.status !== 'approved' ||
          parent[column] !== targetId
        ) {
          return []
        }
      }
      return [
        {
          id: this.add({ content, reader_id: readerId, [column]: targetId, parent_id: parentId })
            .id,
        },
      ]
    }
    if (text.startsWith('SELECT 1 FROM articles') || text.startsWith('SELECT 1 FROM projects')) {
      const table = text.startsWith('SELECT 1 FROM articles') ? 'articles' : 'projects'
      return this.published[table].has(params[0] as string) ? [{}] : []
    }

    // The account route: parent, target, insert.
    if (text.startsWith('SELECT article_id, project_id FROM comments c')) {
      const parent = this.comments.find(entry => entry.id === params[0])
      if (!parent || !this.visible(parent, params[1])) return []
      if (sql.includes('c.parent_id IS NULL') && parent.parent_id) return []
      return [{ article_id: parent.article_id, project_id: parent.project_id }]
    }
    if (
      text.startsWith('SELECT id FROM articles a') ||
      text.startsWith('SELECT id FROM projects p')
    ) {
      const table = text.startsWith('SELECT id FROM articles a') ? 'articles' : 'projects'
      return this.published[table].has(params[0] as string) ? [{ id: params[0] }] : []
    }
    if (text.startsWith('INSERT INTO comments (content, user_id')) {
      const [content, userId, articleId, projectId, parentId, status] = params as [
        string,
        string,
        string | null,
        string | null,
        string | null,
        CommentRecord['status'],
      ]
      return [
        this.add({
          content,
          user_id: userId,
          article_id: articleId,
          project_id: projectId,
          parent_id: parentId,
          status,
        }),
      ] as unknown as Rows
    }
    // A reader's own comment: the owner and the status are part of the statement.
    if (text.startsWith('UPDATE comments c SET content')) {
      const [content, id, readerId] = params as [string, string, string]
      const found = this.comments.find(
        entry => entry.id === id && entry.reader_id === readerId && this.visible(entry, null)
      )
      if (!found) return []
      found.content = content
      return [{ id }]
    }
    if (text.startsWith('DELETE FROM comments WHERE id = $1 AND reader_id = $2')) {
      const [id, readerId] = params as [string, string]
      const found = this.comments.find(
        entry => entry.id === id && entry.reader_id === readerId && entry.status === 'approved'
      )
      if (!found) return []
      this.comments = this.comments.filter(entry => entry.id !== id && entry.parent_id !== id)
      return [{ id }]
    }
    if (text.startsWith('SELECT user_id FROM comments WHERE id')) {
      const found = this.comments.find(entry => entry.id === params[0])
      return found ? [{ user_id: found.user_id }] : []
    }
    if (text.startsWith('UPDATE comments SET status')) {
      const found = this.comments.find(entry => entry.id === params[1])
      if (found) found.status = params[0] as CommentRecord['status']
      return []
    }
    if (text.startsWith('DELETE FROM comments WHERE id')) {
      this.comments = this.comments.filter(
        entry => entry.id !== params[0] && entry.parent_id !== params[0]
      )
      return []
    }

    // Reads: the count and the three shapes of the author select.
    if (sql.includes('author_name') || sql.includes('COUNT(*) as total')) {
      if (sql.includes('c.parent_id = ANY($1)')) {
        const [parents, viewer] = params as [string[], unknown]
        return this.comments
          .filter(
            entry =>
              entry.parent_id && parents.includes(entry.parent_id) && this.visible(entry, viewer)
          )
          .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
          .map(entry => this.row(entry))
      }
      if (sql.includes('WHERE c.id = $1')) {
        return this.comments
          .filter(entry => entry.id === params[0] && this.visible(entry, params[1]))
          .map(entry => this.row(entry))
      }
      // The admin moderation list: flat, replies too, no visibility rule.
      if (!sql.includes('c.parent_id IS NULL')) {
        const filtered = sql.includes('WHERE c.status = $1')
        const all = this.comments
          .filter(entry => !filtered || entry.status === params[0])
          .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        if (sql.includes('COUNT(*) as total')) return [{ total: String(all.length) }]
        const [size, skip] = params.slice(filtered ? 1 : 0) as [number, number]
        return all.slice(skip, skip + size).map(entry => this.row(entry))
      }
      let next = 0
      const articleId = sql.includes('c.article_id = $') ? params[next++] : undefined
      const projectId = sql.includes('c.project_id = $') ? params[next++] : undefined
      const status = sql.includes('c.status = $') ? params[next++] : 'approved'
      const viewer = params[next++]
      const matching = this.comments
        .filter(
          entry =>
            !entry.parent_id &&
            (articleId === undefined || entry.article_id === articleId) &&
            (projectId === undefined || entry.project_id === projectId) &&
            entry.status === status &&
            this.visible(entry, viewer)
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      if (sql.includes('COUNT(*) as total')) return [{ total: String(matching.length) }]
      const [limit, offset] = params.slice(next) as [number, number]
      return matching.slice(offset, offset + limit).map(entry => this.row(entry))
    }

    throw new Error(`FakeCommentDb has no answer for: ${text.slice(0, 80)}`)
  }
}
