import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PostgresClient } from '../database/postgres.module'
import { ActivityService } from './activity.service'
import { ActivityQuerySchema, ActivityResponseSchema, type ActivityType } from './dto/activity.dto'

const id = '11111111-1111-4111-8111-111111111111'
const readerId = '33333333-3333-4333-8333-333333333333'
const at = new Date('2026-01-01T00:00:00.000Z')
const activity = (overrides: Record<string, unknown> = {}) => ({
  id,
  type: 'comment_created',
  actor_id: readerId,
  actor_name: 'Ada Reader',
  actor_avatar: 'https://img.example/ada.png',
  target_type: 'article',
  target_id: id,
  target_title: 'A title',
  target_slug: 'a-title',
  metadata: null,
  created_at: at,
  ...overrides,
})

let query: ReturnType<typeof vi.fn>
let service: ActivityService
const sqlOf = (call: number) => query.mock.calls[call][0] as string

beforeEach(() => {
  query = vi.fn(async (sql: string) => ({
    rows: sql.includes('COUNT(*) as total') ? [{ total: '41' }] : [activity()],
  }))
  service = new ActivityService({ query } as unknown as PostgresClient)
})

describe('the activity feed', () => {
  it('lists a comment by a reader, a guest and an account with name and avatar, and the total of the count', async () => {
    query.mockImplementation(async (sql: string) => ({
      rows: sql.includes('COUNT(*) as total')
        ? [{ total: '3' }]
        : [
            activity(),
            activity({ actor_id: id, actor_name: 'Guest Name', actor_avatar: null, target_type: 'project', target_title: null, target_slug: null }),
            activity({ actor_name: 'Wendy', target_type: null, target_id: null }),
          ],
    }))
    const result = await service.getActivityFeed(ActivityQuerySchema.parse({}))

    expect(result.data).toEqual([
      {
        id,
        type: 'comment_created',
        message: 'Ada Reader commented on "A title"',
        actor: { id: readerId, displayName: 'Ada Reader', avatarUrl: 'https://img.example/ada.png' },
        target: { type: 'article', id, title: 'A title', slug: 'a-title' },
        metadata: undefined,
        createdAt: at.toISOString(),
      },
      {
        id,
        type: 'comment_created',
        message: 'Guest Name commented on "a post"',
        actor: { id, displayName: 'Guest Name', avatarUrl: null },
        target: { type: 'project', id, title: undefined, slug: undefined },
        metadata: undefined,
        createdAt: at.toISOString(),
      },
      expect.objectContaining({ actor: { id: readerId, displayName: 'Wendy', avatarUrl: 'https://img.example/ada.png' }, target: undefined }),
    ])
    for (const entry of result.data) expect(() => ActivityResponseSchema.parse(entry)).not.toThrow()
    expect(result.meta).toEqual({ page: 1, limit: 20, total: 3, totalPages: 1, hasNext: false, hasPrev: false })
    expect(query.mock.calls[0][1]).toEqual([20, 0])
  })

  it('reads comment authors through the shared author rule and left joins, so the count without a join matches', async () => {
    await service.getActivityFeed(ActivityQuerySchema.parse({ type: 'comment_created', page: '2', limit: '10' }))
    const comments = sqlOf(0).split('UNION ALL')[0]
    expect(comments).toContain('COALESCE(c.user_id, c.reader_id, c.id) as actor_id')
    expect(comments).toContain("COALESCE(c.guest_name, r.display_name, u.display_name, u.nickname, u.first_name, 'User') as actor_name")
    expect(comments).toContain('COALESCE(r.avatar_url, u.avatar_url) as actor_avatar')
    expect(comments).toContain('LEFT JOIN users u ON u.id = c.user_id')
    expect(comments).toContain('LEFT JOIN readers r ON r.id = c.reader_id')
    // No inner join may drop a comment that the count includes.
    expect(comments.replace(/LEFT JOIN/g, '')).not.toContain('JOIN')
    expect(comments).toContain("WHERE c.status != 'spam'")
    expect(sqlOf(1)).toContain("SELECT id FROM comments WHERE status != 'spam'")
    // Nothing private is selected or returned.
    expect(sqlOf(0)).not.toMatch(/guest_email|firebase_uid|\bemail\b|password/)
    expect(comments.split('FROM comments c')[0]).not.toContain('staff_user_id')
    expect(query.mock.calls[0][1]).toEqual([10, 10])
  })

  it.each([
    [undefined, ['comments', 'articles', 'users'], ''],
    ['comment_created', ['comments'], ''],
    ['article_published', ['articles'], "WHERE a.status = 'published'"],
    ['article_created', ['articles'], "WHERE a.status = 'draft'"],
    ['user_registered', ['users'], ''],
    ['project_liked', [], ''],
  ] as [ActivityType | undefined, string[], string][])('reads only the sources of type %s', async (type, sources, filter) => {
    const result = await service.getActivityFeed(ActivityQuerySchema.parse(type ? { type } : {}))
    const feedSources = { comments: 'FROM comments c', articles: 'FROM articles a', users: 'FROM users u' }
    for (const [source, text] of Object.entries(feedSources)) {
      expect(sqlOf(0).includes(text), source).toBe(sources.includes(source))
      expect(sqlOf(1).includes(`SELECT id FROM ${source}`), source).toBe(sources.includes(source))
    }
    expect(sqlOf(0)).toContain(filter)
    expect(result.meta).toMatchObject({ total: 41, totalPages: 3, hasNext: true, hasPrev: false })
  })

  it('reads a missing count as zero', async () => {
    query.mockImplementation(async () => ({ rows: [] }))
    const result = await service.getActivityFeed(ActivityQuerySchema.parse({}))
    expect(result).toEqual({ data: [], meta: { page: 1, limit: 20, total: 0, totalPages: 0, hasNext: false, hasPrev: false } })
  })

  it.each([
    ['comment_replied', 'Ada Reader replied to a comment'],
    ['article_created', 'Ada Reader created article "A title"'],
    ['article_published', 'Ada Reader published "A title"'],
    ['article_liked', 'Ada Reader liked "A title"'],
    ['project_created', 'Ada Reader created project "A title"'],
    ['project_liked', 'Ada Reader liked project "A title"'],
    ['user_registered', 'Ada Reader joined the platform'],
    ['user_verified', 'Ada Reader verified their email'],
    ['something_else', 'Ada Reader performed an action'],
  ])('words a %s activity', async (type, message) => {
    query.mockImplementation(async (sql: string) => ({
      rows: sql.includes('COUNT(*) as total') ? [{ total: '1' }] : [activity({ type, metadata: { a: 1 } })],
    }))
    const result = await service.getActivityFeed(ActivityQuerySchema.parse({}))
    expect(result.data[0]).toMatchObject({ message, metadata: { a: 1 } })
  })
})

describe('the recent comments of the dashboard', () => {
  const comment = (overrides: Record<string, unknown> = {}) => ({
    id,
    content: 'Words',
    status: 'approved',
    created_at: at,
    user_id: readerId,
    user_name: 'Ada Reader',
    user_avatar: 'https://img.example/ada.png',
    target_title: 'A title',
    target_type: 'article',
    ...overrides,
  })

  it('lists comments by a reader, a guest and an account with name and avatar, a guest without one', async () => {
    query.mockResolvedValue({
      rows: [
        comment(),
        comment({ user_id: id, user_name: 'Guest Name', user_avatar: null, status: 'pending', target_type: 'project' }),
        comment({ user_name: 'Wendy', target_title: null, target_type: null }),
      ],
    })
    const result = await service.getRecentComments(5)
    expect(result).toEqual([
      { id, content: 'Words', status: 'approved', createdAt: at.toISOString(), user: { id: readerId, displayName: 'Ada Reader', avatarUrl: 'https://img.example/ada.png' }, targetTitle: 'A title', targetType: 'article' },
      { id, content: 'Words', status: 'pending', createdAt: at.toISOString(), user: { id, displayName: 'Guest Name', avatarUrl: null }, targetTitle: 'A title', targetType: 'project' },
      { id, content: 'Words', status: 'approved', createdAt: at.toISOString(), user: { id: readerId, displayName: 'Wendy', avatarUrl: 'https://img.example/ada.png' }, targetTitle: null, targetType: null },
    ])
    expect(query.mock.calls[0][1]).toEqual([5])
  })

  it('reads authors through the shared author rule with left joins only, and nothing private', async () => {
    await service.getRecentComments()
    const sql = sqlOf(0)
    expect(query.mock.calls[0][1]).toEqual([10])
    expect(sql).toContain('COALESCE(c.user_id, c.reader_id, c.id) as user_id')
    expect(sql).toContain("COALESCE(c.guest_name, r.display_name, u.display_name, u.nickname, u.first_name, 'User') as user_name")
    expect(sql).toContain('COALESCE(r.avatar_url, u.avatar_url) as user_avatar')
    expect(sql.replace(/LEFT JOIN/g, '')).not.toContain('JOIN')
    expect(sql).not.toMatch(/guest_email|firebase_uid|\bemail\b|password/)
    expect(sql.split('FROM comments c')[0]).not.toContain('staff_user_id')
  })
})

describe('the dashboard numbers', () => {
  it('reads the counts as numbers, and missing ones as zero', async () => {
    query.mockResolvedValueOnce({
      rows: [{ total_comments: '7', pending_comments: '2', total_articles: 3, published_articles: '1', total_users: '4', new_users_today: null, total_likes: undefined }],
    })
    expect(await service.getStats()).toEqual({
      totalComments: 7,
      pendingComments: 2,
      totalArticles: 3,
      publishedArticles: 1,
      totalUsers: 4,
      newUsersToday: 0,
      totalLikes: 0,
    })
  })
})
