import {
  COMMENT_AUTHOR_AVATAR,
  COMMENT_AUTHOR_IS_STAFF,
  COMMENT_AUTHOR_JOINS,
  COMMENT_AUTHOR_NAME,
  commentAuthorKind,
} from '../../common/content/comment-author'
import { commentVisibility, contentVisibility } from '../../common/content/visibility'
import {
  Inject,
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common'
import {
  CommentNotFoundError,
  CommentParentInvalidError,
  CommentTargetNotFoundError,
  ReaderCommentRateLimitedError,
} from '../../common/errors'
import { POSTGRES_CLIENT, type PostgresClient } from '../database/postgres.module'
import {
  CreateCommentDto,
  ReaderCommentDto,
  UpdateCommentDto,
  CommentQueryDto,
  ModerationQueryDto,
  type CommentResponse,
  type ModerationCommentResponse,
  type PaginationMeta,
} from './dto/comment.dto'

/** A reader may store this many comments and replies together in any window. */
export const READER_COMMENT_LIMIT = 8
export const READER_COMMENT_WINDOW_SECONDS = 60

/** A reader may edit and delete this many times together in any window. */
export const READER_COMMENT_CHANGE_LIMIT = 20
export const READER_COMMENT_CHANGE_WINDOW_MS = 60_000
const CHANGE_SWEEP_THRESHOLD = 10_000

interface CommentRow {
  id: string
  content: string
  user_id: string | null
  reader_id: string | null
  author_name: string
  author_avatar_url: string | null
  author_is_staff: boolean
  article_id: string | null
  project_id: string | null
  parent_id: string | null
  status: 'pending' | 'approved' | 'rejected' | 'spam'
  likes_count: number
  created_at: Date
  updated_at: Date
}

// The one select every comment read goes through, and with `toResponse` and
// `toModerationResponse` the one place that decides what a response says about
// an author. The author rule itself is in `common/content/comment-author.ts`.
const COMMENT_SELECT = `SELECT c.id, c.content, c.user_id, c.reader_id, c.article_id, c.project_id,
        c.parent_id, c.status, c.likes_count, c.created_at, c.updated_at,
        ${COMMENT_AUTHOR_NAME} AS author_name,
        ${COMMENT_AUTHOR_AVATAR} AS author_avatar_url,
        ${COMMENT_AUTHOR_IS_STAFF} AS author_is_staff
       FROM comments c
       ${COMMENT_AUTHOR_JOINS}`

/** A row of the admin moderation list: the author's kind, and no author id. */
function toModerationResponse(row: CommentRow): ModerationCommentResponse {
  return {
    id: row.id,
    content: row.content,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    parentId: row.parent_id,
    articleId: row.article_id,
    projectId: row.project_id,
    author: {
      kind: commentAuthorKind(row),
      displayName: row.author_name,
      avatarUrl: row.author_avatar_url,
      isStaff: row.author_is_staff,
    },
  }
}

function toResponse(row: CommentRow, isLiked: boolean): CommentResponse {
  return {
    id: row.id,
    content: row.content,
    user: {
      // The account id, else the reader id, else (a guest) the comment's own id.
      id: row.user_id ?? row.reader_id ?? row.id,
      displayName: row.author_name,
      avatarUrl: row.author_avatar_url,
      isStaff: row.author_is_staff,
    },
    userId: row.user_id,
    articleId: row.article_id,
    projectId: row.project_id,
    parentId: row.parent_id,
    status: row.status,
    likesCount: row.likes_count,
    isLiked,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

@Injectable()
export class CommentsService {
  // Edits and deletes per reader, kept in memory: nothing stored says that an
  // edit or a delete happened, so there is nothing in the database to count.
  // Note: per gateway instance. A reader can only touch their own comments, so
  // going over it on several instances does little harm.
  private readonly changes = new Map<string, number[]>()
  /** The limiter's clock; replaced in specs. */
  now: () => number = Date.now

  constructor(@Inject(POSTGRES_CLIENT) private readonly db: PostgresClient) {}

  /**
   * Stores a comment or a one-level reply by a signed-in website reader, approved
   * at once. Only on a published article or project: a reader has no author or
   * admin exception. Limited per reader, counted from the stored comments so the
   * limit is the same on every gateway instance.
   */
  async createForReader(readerId: string, dto: ReaderCommentDto): Promise<CommentResponse> {
    const recent = await this.db.query(
      `SELECT count(*)::int AS recent,
              CEIL(EXTRACT(EPOCH FROM (min(created_at) + make_interval(secs => $2) - now())))::int AS wait_seconds
       FROM comments
       WHERE reader_id = $1 AND created_at > now() - make_interval(secs => $2)`,
      [readerId, READER_COMMENT_WINDOW_SECONDS]
    )
    if ((recent.rows[0]?.recent as number) >= READER_COMMENT_LIMIT) {
      const wait = Number(recent.rows[0].wait_seconds)
      throw new ReaderCommentRateLimitedError(
        Math.min(READER_COMMENT_WINDOW_SECONDS, Math.max(1, Number.isFinite(wait) ? wait : 1))
      )
    }

    const [table, column, targetId] = dto.articleId
      ? (['articles', 'article_id', dto.articleId] as const)
      : (['projects', 'project_id', dto.projectId] as const)

    // One statement: the target must be published and, for a reply, the parent
    // must be an approved top-level comment on that same target.
    const inserted = await this.db
      .query(
        `INSERT INTO comments (content, reader_id, ${column}, parent_id, status)
         SELECT $1, $2, t.id, $4::uuid, 'approved' FROM ${table} t
         WHERE t.id = $3 AND t.status = 'published'
           AND ($4::uuid IS NULL OR EXISTS (
             SELECT 1 FROM comments p
             WHERE p.id = $4 AND p.parent_id IS NULL AND p.status = 'approved' AND p.${column} = t.id
           ))
         FOR SHARE OF t
         RETURNING id`,
        [dto.content, readerId, targetId, dto.parentId ?? null]
      )
      .catch((error: unknown) => {
        // The parent was deleted between the check and the insert.
        if ((error as { constraint?: string } | null)?.constraint === 'comments_parent_id_fkey') {
          throw new CommentParentInvalidError()
        }
        throw error
      })

    if (inserted.rows.length === 0) {
      const target = await this.db.query(
        `SELECT 1 FROM ${table} WHERE id = $1 AND status = 'published'`,
        [targetId]
      )
      if (target.rows.length === 0 || !dto.parentId) throw new CommentTargetNotFoundError()
      throw new CommentParentInvalidError()
    }

    return this.findById(inserted.rows[0].id as string)
  }

  /**
   * Changes the text of a reader's own comment, and nothing else. The owner is
   * checked in the statement that writes. A comment that is missing, someone
   * else's, not approved or no longer shown gets one answer.
   */
  async updateForReader(readerId: string, id: string, content: string): Promise<CommentResponse> {
    this.countReaderChange(readerId)
    const updated = await this.db.query(
      `UPDATE comments c SET content = $1
       WHERE c.id = $2 AND c.reader_id = $3 AND c.status = 'approved'
         AND ${commentVisibility('c', 'NULL::uuid')}
       RETURNING c.id`,
      [content, id, readerId]
    )
    if (updated.rows.length === 0) throw new CommentNotFoundError()
    return this.findById(id).catch((error: unknown) => {
      // Removed or hidden between the write and the read.
      if (error instanceof NotFoundException) throw new CommentNotFoundError()
      throw error
    })
  }

  /**
   * Deletes a reader's own approved comment. The replies under it go with it,
   * other people's too (`parent_id ... ON DELETE CASCADE`).
   */
  async deleteForReader(readerId: string, id: string): Promise<void> {
    this.countReaderChange(readerId)
    const deleted = await this.db.query(
      `DELETE FROM comments WHERE id = $1 AND reader_id = $2 AND status = 'approved' RETURNING id`,
      [id, readerId]
    )
    if (deleted.rows.length === 0) throw new CommentNotFoundError()
  }

  /** Counts one edit or delete, refused or not; throws once the reader is over the limit. */
  private countReaderChange(readerId: string): void {
    const now = this.now()
    const recent = (this.changes.get(readerId) ?? []).filter(
      at => now - at < READER_COMMENT_CHANGE_WINDOW_MS
    )
    if (recent.length >= READER_COMMENT_CHANGE_LIMIT) {
      this.changes.set(readerId, recent)
      const waitMs = recent[0] + READER_COMMENT_CHANGE_WINDOW_MS - now
      throw new ReaderCommentRateLimitedError(Math.max(1, Math.ceil(waitMs / 1000)))
    }
    recent.push(now)
    this.changes.set(readerId, recent)

    if (this.changes.size > CHANGE_SWEEP_THRESHOLD) {
      for (const [key, times] of this.changes) {
        if (times.every(at => now - at >= READER_COMMENT_CHANGE_WINDOW_MS)) this.changes.delete(key)
      }
    }
  }

  /**
   * Batch fetch liked comment IDs for a user — avoids N+1 in list queries
   */
  private async getLikedCommentIdsBatch(
    commentIds: string[],
    userId?: string
  ): Promise<Set<string>> {
    if (!userId || commentIds.length === 0) return new Set()
    const result = await this.db.query(
      'SELECT comment_id FROM likes WHERE comment_id = ANY($1) AND user_id = $2',
      [commentIds, userId]
    )
    return new Set(result.rows.map(r => r.comment_id as string))
  }

  /**
   * Batch fetch replies for multiple parent comments — avoids N+1 in list queries
   */
  private async getRepliesBatch(
    parentIds: string[],
    userId?: string
  ): Promise<Map<string, CommentResponse[]>> {
    const map = new Map<string, CommentResponse[]>()
    if (parentIds.length === 0) return map

    const result = await this.db.query(
      `${COMMENT_SELECT}
       WHERE c.parent_id = ANY($1) AND ${commentVisibility('c', '$2')}
       ORDER BY c.created_at ASC`,
      [parentIds, userId ?? null]
    )

    const replyRows = result.rows as unknown as CommentRow[]
    const likedReplyIds = await this.getLikedCommentIdsBatch(
      replyRows.map(r => r.id),
      userId
    )

    for (const row of replyRows) {
      const parentId = row.parent_id ?? ''
      const replies = map.get(parentId) ?? []
      replies.push(toResponse(row, likedReplyIds.has(row.id)))
      map.set(parentId, replies)
    }
    return map
  }

  /**
   * Get paginated list of comments
   */
  async findAll(
    query: CommentQueryDto,
    userId?: string
  ): Promise<{ data: CommentResponse[]; meta: PaginationMeta }> {
    const conditions: string[] = ['c.parent_id IS NULL'] // Only top-level comments
    const params: unknown[] = []
    let paramIndex = 1

    // Article filter
    if (query.articleId) {
      conditions.push(`c.article_id = $${paramIndex++}`)
      params.push(query.articleId)
    }

    // Project filter
    if (query.projectId) {
      conditions.push(`c.project_id = $${paramIndex++}`)
      params.push(query.projectId)
    }

    // Status filter (default to approved for public)
    if (query.status) {
      conditions.push(`c.status = $${paramIndex++}`)
      params.push(query.status)
    } else {
      conditions.push(`c.status = 'approved'`)
    }

    conditions.push(commentVisibility('c', `$${paramIndex++}`))
    params.push(userId ?? null)

    const whereClause = `WHERE ${conditions.join(' AND ')}`

    // Get total count
    const countResult = await this.db.query(
      `SELECT COUNT(*) as total FROM comments c ${whereClause}`,
      params
    )
    const total = parseInt(countResult.rows[0].total as string, 10)

    // Get paginated results
    const offset = (query.page - 1) * query.limit
    params.push(query.limit, offset)

    const result = await this.db.query(
      `${COMMENT_SELECT}
       ${whereClause}
       ORDER BY c.created_at DESC
       LIMIT $${paramIndex++} OFFSET $${paramIndex}`,
      params
    )

    const totalPages = Math.ceil(total / query.limit)

    // Batch fetch likes and replies to avoid N+1 queries
    const rows = result.rows as unknown as CommentRow[]
    const commentIds = rows.map(r => r.id)
    const [likedIds, repliesMap] = await Promise.all([
      this.getLikedCommentIdsBatch(commentIds, userId),
      this.getRepliesBatch(commentIds, userId),
    ])

    const comments: CommentResponse[] = rows.map(row => ({
      ...toResponse(row, likedIds.has(row.id)),
      replies: repliesMap.get(row.id) ?? [],
    }))

    return {
      data: comments,
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNext: query.page < totalPages,
        hasPrev: query.page > 1,
      },
    }
  }

  /**
   * The moderation list for admins: every comment and reply as one flat list,
   * newest first, whatever its status and whatever the state of its article or
   * project. The caller is a verified admin (the route's guard), so no
   * visibility rule applies here.
   */
  async findForModeration(
    query: ModerationQueryDto
  ): Promise<{ data: ModerationCommentResponse[]; meta: PaginationMeta }> {
    const where = query.status ? 'WHERE c.status = $1' : ''
    const params: unknown[] = query.status ? [query.status] : []

    const countResult = await this.db.query(
      `SELECT COUNT(*) as total FROM comments c ${where}`,
      params
    )
    const total = parseInt(countResult.rows[0].total as string, 10)

    const result = await this.db.query(
      `${COMMENT_SELECT}
       ${where}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.limit, (query.page - 1) * query.limit]
    )

    const totalPages = Math.ceil(total / query.limit)
    return {
      data: (result.rows as unknown as CommentRow[]).map(toModerationResponse),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages,
        hasNext: query.page < totalPages,
        hasPrev: query.page > 1,
      },
    }
  }

  /**
   * Get comment by ID
   */
  async findById(id: string, userId?: string): Promise<CommentResponse> {
    const result = await this.db.query(
      `${COMMENT_SELECT}
       WHERE c.id = $1 AND ${commentVisibility('c', '$2')}`,
      [id, userId ?? null]
    )

    if (result.rows.length === 0) {
      throw new NotFoundException(`Comment with ID ${id} not found`)
    }

    const row = result.rows[0] as unknown as CommentRow
    const [likedIds, repliesMap] = await Promise.all([
      this.getLikedCommentIdsBatch([row.id], userId),
      this.getRepliesBatch([row.id], userId),
    ])
    return { ...toResponse(row, likedIds.has(row.id)), replies: repliesMap.get(row.id) ?? [] }
  }

  /**
   * Create a new comment
   */
  async create(dto: CreateCommentDto, userId: string): Promise<CommentResponse> {
    // Validate parent comment if provided
    if (dto.parentId) {
      const parent = await this.db.query(
        // Replies are one level deep: the parent must itself be a top-level comment.
        `SELECT article_id, project_id FROM comments c
         WHERE id = $1 AND c.parent_id IS NULL AND ${commentVisibility('c', '$2')}`,
        [dto.parentId, userId]
      )
      if (parent.rows.length === 0) {
        throw new BadRequestException('Parent comment not found')
      }
      // Ensure reply is for the same article/project as parent
      if (dto.articleId && parent.rows[0].article_id !== dto.articleId) {
        throw new BadRequestException('Reply must be for the same article as parent comment')
      }
      if (dto.projectId && parent.rows[0].project_id !== dto.projectId) {
        throw new BadRequestException('Reply must be for the same project as parent comment')
      }
    }

    // Validate article exists if provided
    if (dto.articleId) {
      const article = await this.db.query(
        `SELECT id FROM articles a WHERE a.id = $1 AND ${contentVisibility('a', '$2')}`,
        [dto.articleId, userId]
      )
      if (article.rows.length === 0) {
        throw new BadRequestException('Article not found')
      }
    }

    // Validate project exists if provided
    if (dto.projectId) {
      const project = await this.db.query(
        `SELECT id FROM projects p WHERE p.id = $1 AND ${contentVisibility('p', '$2')}`,
        [dto.projectId, userId]
      )
      if (project.rows.length === 0) {
        throw new BadRequestException('Project not found')
      }
    }

    const result = await this.db.query(
      `INSERT INTO comments (content, user_id, article_id, project_id, parent_id, status)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        dto.content,
        userId,
        dto.articleId ?? null,
        dto.projectId ?? null,
        dto.parentId ?? null,
        'approved',
      ] // Auto-approve for now
    )

    return this.findById(result.rows[0].id as string, userId)
  }

  /**
   * Update a comment
   */
  async update(
    id: string,
    dto: UpdateCommentDto,
    userId: string,
    isAdmin = false
  ): Promise<CommentResponse> {
    const existing = await this.db.query('SELECT user_id FROM comments WHERE id = $1', [id])
    if (existing.rows.length === 0) {
      throw new NotFoundException(`Comment with ID ${id} not found`)
    }

    // Only author can edit content, only admin can change status
    if (dto.content !== undefined && existing.rows[0].user_id !== userId) {
      throw new ForbiddenException('You can only edit your own comments')
    }

    if (dto.status !== undefined && !isAdmin) {
      throw new ForbiddenException('Only admins can change comment status')
    }

    const updates: string[] = []
    const values: unknown[] = []
    let paramIndex = 1

    if (dto.content !== undefined) {
      updates.push(`content = $${paramIndex++}`)
      values.push(dto.content)
    }

    if (dto.status !== undefined) {
      updates.push(`status = $${paramIndex++}`)
      values.push(dto.status)
    }

    if (updates.length > 0) {
      values.push(id)
      await this.db.query(
        `UPDATE comments SET ${updates.join(', ')} WHERE id = $${paramIndex}`,
        values
      )
    }

    return this.findById(id, userId)
  }

  /**
   * Delete a comment
   */
  async delete(id: string, userId: string, isAdmin = false): Promise<void> {
    const existing = await this.db.query('SELECT user_id FROM comments WHERE id = $1', [id])
    if (existing.rows.length === 0) {
      throw new NotFoundException(`Comment with ID ${id} not found`)
    }

    if (existing.rows[0].user_id !== userId && !isAdmin) {
      throw new ForbiddenException('You can only delete your own comments')
    }

    await this.db.query('DELETE FROM comments WHERE id = $1', [id])
  }
}
