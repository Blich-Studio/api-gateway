import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CommentsService } from './comments.service'
import { CommentQuerySchema, CreateCommentSchema, CommentResponseSchema, ReaderCommentSchema } from './dto/comment.dto'
import type { PostgresClient } from '../database/postgres.module'
const id = '11111111-1111-4111-8111-111111111111'
const projectId = '22222222-2222-4222-8222-222222222222'
const row = { id, content: 'Useful comment', user_id: id, reader_id: null, author_name: 'Reader', author_avatar_url: null, author_is_staff: false, article_id: id, project_id: null, parent_id: null, status: 'approved', likes_count: 1, created_at: new Date('2026-01-01'), updated_at: new Date('2026-01-01') }
let query: ReturnType<typeof vi.fn>, service: CommentsService
beforeEach(() => {
 query = vi.fn(async (sql:string) => {
  if(sql.includes('COUNT(*)')) return {rows:[{total:'1'}]}
  if(sql.includes('FROM likes')) return {rows:[{comment_id:id}]}
  if(sql.includes('c.parent_id =')) return {rows:[{...row,id:projectId,parent_id:id}]}
  return {rows:[row]}
 })
 service = new CommentsService({query} as unknown as PostgresClient)
})
describe('comment reading and moderation', () => {
 it.each([undefined,id])('returns visible comments and replies for viewer %s', async viewer => {
  const result = await service.findAll(CommentQuerySchema.parse({articleId:id,page:1,limit:10}),viewer)
  expect(result.data[0]).toMatchObject({content:'Useful comment',isLiked:!!viewer})
  expect(result.data[0].replies?.[0]).toMatchObject({parentId:id,content:'Useful comment'})
  expect(result.meta).toMatchObject({total:1,hasNext:false,hasPrev:false})
 })
 it('paginates filtered project comments without replies', async () => {
  query.mockImplementation(async (sql:string) => ({ rows: sql.includes('COUNT(*)') ? [{total:'60'}] : sql.includes('c.parent_id =') ? [] : [row] }))
  const result = await service.findAll(CommentQuerySchema.parse({projectId,page:2,limit:20,status:'pending'}))
  expect(result.meta).toMatchObject({hasNext:true,hasPrev:true});expect(result.data[0].replies).toEqual([])
 })
 it.each([undefined,id])('reads one visible comment with replies for %s', async viewer => {
  const result = await service.findById(id,viewer)
  expect(result.isLiked).toBe(!!viewer);expect(result.replies).toHaveLength(1)
  expect(CommentResponseSchema.parse(result)).toEqual(result)
 })
 it('returns not-found for an inaccessible comment', async () => {query.mockResolvedValueOnce({rows:[]});await expect(service.findById(id)).rejects.toMatchObject({status:404})})
 it.each(['articleId','projectId'] as const)('creates a comment on accessible %s', async parent => {
  const result = await service.create({content:'New comment',[parent]:id},id)
  expect(result.id).toBe(id)
  const insert=query.mock.calls.find(([sql])=>sql.startsWith('INSERT INTO comments'))!
  expect(insert[1]).toEqual(['New comment',id,parent==='articleId'?id:null,parent==='projectId'?id:null,null,'approved'])
 })
 it('creates a reply on the same accessible article', async () => {
  await service.create({content:'Reply',articleId:id,parentId:id},id)
  expect(query.mock.calls[0][0]).toContain('comment_viewer.is_verified = true')
 })
 it.each(['parentId','articleId','projectId'] as const)('rejects an inaccessible %s before insertion', async parent => {
  query.mockResolvedValueOnce({rows:[]})
  await expect(service.create({content:'Reply',[parent]:id},id)).rejects.toMatchObject({status:400})
  expect(query.mock.calls.some(([sql])=>sql.startsWith('INSERT'))).toBe(false)
 })
 it.each(['articleId','projectId'] as const)('rejects replies attached to a different %s', async parent => {
  await expect(service.create({content:'Reply',parentId:id,[parent]:projectId},id)).rejects.toMatchObject({status:400})
 })
 it('allows the author to edit content', async () => { await service.update(id,{content:'Edited'},id);expect(query).toHaveBeenCalledWith('UPDATE comments SET content = $1 WHERE id = $2',['Edited',id]) })
 it('allows admins to moderate status without rewriting content', async () => { await service.update(id,{status:'spam'},'admin',true);expect(query).toHaveBeenCalledWith('UPDATE comments SET status = $1 WHERE id = $2',['spam',id]) })
 it('treats an empty update as a read', async () => {await service.update(id,{},id);expect(query.mock.calls.some(([sql])=>sql.startsWith('UPDATE'))).toBe(false)})
 it('rejects edits to a missing comment', async () => { query.mockResolvedValueOnce({rows:[]});await expect(service.update(id,{content:'Edit'},id)).rejects.toMatchObject({status:404}) })
 it('rejects another user editing content, even an admin', async () => {await expect(service.update(id,{content:'Edit'},'other',true)).rejects.toMatchObject({status:403})})
 it('rejects non-admin moderation', async () => {await expect(service.update(id,{status:'spam'},id)).rejects.toMatchObject({status:403})})
 it.each([[id,false],['admin',true]])('allows authorized deletion by %s',async (viewer,admin)=>{ await service.delete(id,viewer as string,admin as boolean);expect(query).toHaveBeenLastCalledWith('DELETE FROM comments WHERE id = $1',[id]) })
 it('rejects deletion of missing comments',async()=>{query.mockResolvedValueOnce({rows:[]});await expect(service.delete(id,id)).rejects.toMatchObject({status:404})})
 it('rejects unauthorized deletion',async()=>{await expect(service.delete(id,'other')).rejects.toMatchObject({status:403})})
 it('requires exactly one content parent at the request boundary',()=>{
  expect(CreateCommentSchema.safeParse({content:'Hi',articleId:id}).success).toBe(true)
  expect(CreateCommentSchema.safeParse({content:'Hi',projectId}).success).toBe(true)
  expect(CreateCommentSchema.safeParse({content:'Hi'}).success).toBe(false)
  expect(CreateCommentSchema.safeParse({content:'Hi',articleId:id,projectId}).success).toBe(false)
 })
})

describe('the author of a comment in a response', () => {
  const readerId = '33333333-3333-4333-8333-333333333333'
  it.each([
    ['a CMS account', { user_id: projectId, reader_id: null, author_is_staff: true }, projectId, true],
    ['a reader', { user_id: null, reader_id: readerId, author_avatar_url: 'https://img.example/a.png' }, readerId, false],
    ['a guest', { user_id: null, reader_id: null, author_name: 'Guest' }, id, false],
  ])('identifies %s by the right id and nothing more', async (_label, columns, authorId, isStaff) => {
    query.mockImplementation(async (sql: string) => ({ rows: sql.includes('c.parent_id =') || sql.includes('FROM likes') ? [] : [{ ...row, ...columns }] }))
    const result = await service.findById(id)
    expect(result.user).toEqual({ id: authorId, displayName: (columns as { author_name?: string }).author_name ?? 'Reader', avatarUrl: (columns as { author_avatar_url?: string }).author_avatar_url ?? null, isStaff })
    expect(result.userId).toBe(columns.user_id)
    expect(result).not.toHaveProperty('readerId')
  })
  it('reads authors through one select that names its columns and never the private ones', async () => {
    await service.findAll(CommentQuerySchema.parse({ articleId: id }), id)
    await service.findById(id, id)
    const selects = query.mock.calls.map(([sql]) => sql as string).filter(sql => sql.includes('author_name'))
    expect(selects).toHaveLength(4)
    for (const sql of selects) {
      expect(sql).not.toMatch(/c\.\*|guest_email|firebase_uid|\bemail\b|password/)
      expect(sql.split('FROM comments c')[0]).not.toContain('staff_user_id')
      expect(sql).toContain("su.is_verified AND su.role IN ('writer', 'admin')")
    }
  })
})

describe('a reader writes a comment', () => {
  const readerId = '33333333-3333-4333-8333-333333333333'
  const inserts = () => query.mock.calls.filter(([sql]) => (sql as string).trimStart().startsWith('INSERT INTO comments'))
  const answers = (overrides: { recent?: unknown; inserted?: unknown[] | Error; target?: unknown[] }) =>
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('AS recent')) return { rows: [overrides.recent ?? { recent: 0, wait_seconds: null }] }
      if (sql.trimStart().startsWith('INSERT INTO comments')) {
        if (overrides.inserted instanceof Error) throw overrides.inserted
        return { rows: overrides.inserted ?? [{ id }] }
      }
      if (sql.startsWith('SELECT 1 FROM')) return { rows: overrides.target ?? [] }
      if (sql.includes('FROM likes') || sql.includes('c.parent_id =')) return { rows: [] }
      return { rows: [{ ...row, user_id: null, reader_id: readerId }] }
    })

  it.each([
    ['articleId', 'articles', 'article_id'],
    ['projectId', 'projects', 'project_id'],
  ] as const)('stores an approved comment by %s only if the target is published', async (field, table, column) => {
    answers({})
    const result = await service.createForReader(readerId, ReaderCommentSchema.parse({ content: ' Hello ', [field]: projectId }))
    expect(result.user.id).toBe(readerId)
    const [[sql, params]] = inserts()
    expect(sql).toContain(`INSERT INTO comments (content, reader_id, ${column}, parent_id, status)`)
    expect(sql).toContain(`'approved' FROM ${table} t`)
    expect(sql).toContain("t.status = 'published'")
    expect(sql).toContain(`p.parent_id IS NULL AND p.status = 'approved' AND p.${column} = t.id`)
    expect(sql).not.toMatch(/content_viewer|user_id/)
    expect(params).toEqual(['Hello', readerId, projectId, null])
  })
  it('stores a reply with its parent', async () => {
    answers({})
    await service.createForReader(readerId, ReaderCommentSchema.parse({ content: 'Reply', articleId: id, parentId: projectId }))
    expect(inserts()[0][1]).toEqual(['Reply', readerId, id, projectId])
  })
  it('counts the limit per reader and refuses the ninth write with the wait', async () => {
    answers({ recent: { recent: 8, wait_seconds: 42 } })
    await expect(service.createForReader(readerId, { content: 'Ninth', articleId: id })).rejects.toMatchObject({ code: 'READER_COMMENT_RATE_LIMITED', status: 429, retryAfterSeconds: 42 })
    expect(inserts()).toHaveLength(0)
    expect(query.mock.calls[0][0]).toContain('WHERE reader_id = $1')
    expect(query.mock.calls[0][1]).toEqual([readerId, 60])
  })
  it.each([[null, 1], [0, 1], [-3, 1], [600, 60]])('keeps the wait between one second and the window (%s)', async (wait_seconds, expected) => {
    answers({ recent: { recent: 9, wait_seconds } })
    await expect(service.createForReader(readerId, { content: 'x', articleId: id })).rejects.toMatchObject({ retryAfterSeconds: expected })
  })
  it('allows the eighth write', async () => {
    answers({ recent: { recent: 7, wait_seconds: 10 } })
    await expect(service.createForReader(readerId, { content: 'Eighth', articleId: id })).resolves.toMatchObject({ id })
  })
  it.each([
    ['an unknown or unpublished target', { articleId: id }, [], 'COMMENT_TARGET_NOT_FOUND', 404],
    ['an unpublished target, even for a reply', { projectId, parentId: id }, [], 'COMMENT_TARGET_NOT_FOUND', 404],
    ['a parent that is not an approved top-level comment there', { articleId: id, parentId: projectId }, [{}], 'COMMENT_PARENT_INVALID', 400],
    ['a target unpublished while the comment was being stored', { articleId: id }, [{}], 'COMMENT_TARGET_NOT_FOUND', 404],
  ])('stores nothing for %s', async (_label, target, published, code, status) => {
    answers({ inserted: [], target: published })
    await expect(service.createForReader(readerId, { content: 'x', ...target })).rejects.toMatchObject({ code, status })
  })
  it('reads a parent deleted during the insert as an invalid parent, and passes other failures on', async () => {
    answers({ inserted: Object.assign(new Error('fk'), { constraint: 'comments_parent_id_fkey' }) })
    await expect(service.createForReader(readerId, { content: 'x', articleId: id, parentId: projectId })).rejects.toMatchObject({ code: 'COMMENT_PARENT_INVALID' })
    const lost = new Error('connection lost')
    answers({ inserted: lost })
    await expect(service.createForReader(readerId, { content: 'x', articleId: id })).rejects.toBe(lost)
  })
  it('accepts 1 to 3000 characters after trimming, one target, and no unknown field', () => {
    const ok = (input: unknown) => ReaderCommentSchema.safeParse(input).success
    expect(ReaderCommentSchema.parse({ content: '  a  ', articleId: id }).content).toBe('a')
    expect(ok({ content: 'x'.repeat(3000), projectId })).toBe(true)
    expect(ok({ content: ' ' + 'x'.repeat(3000) + ' ', projectId, parentId: id })).toBe(true)
    for (const bad of [
      { content: '', articleId: id }, { content: '   ', articleId: id }, { content: 'x'.repeat(3001), articleId: id },
      { content: 'x' }, { content: 'x', articleId: id, projectId }, { articleId: id },
      { content: 'x', articleId: 'not-a-uuid' }, { content: 'x', articleId: id, parentId: 'nope' },
      { content: 'x', articleId: id, readerId }, { content: 'x', articleId: id, userId: id },
      { content: 'x', articleId: id, status: 'approved' }, { content: 'x', articleId: id, name: 'Guest', email: 'g@example.test' },
      { content: 42, articleId: id },
    ]) expect(ok(bad), JSON.stringify(bad)).toBe(false)
  })
})

describe('a CMS account replies', () => {
  it('only to a top-level comment', async () => {
    await service.create({ content: 'Reply', articleId: id, parentId: id }, id)
    expect(query.mock.calls[0][0]).toContain('c.parent_id IS NULL')
  })
})

