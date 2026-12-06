import { type INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { PassportModule } from '@nestjs/passport'
import { Test } from '@nestjs/testing'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import { createServer, type Server } from 'node:http'
import { type AddressInfo } from 'node:net'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { ZodValidationPipe } from 'nestjs-zod'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AppConfigModule, AppConfigService } from '../../common/config'
import { FakeCommentDb } from '../../../test/support/fake-comment-db'
import { FakeReaderDb, type UserRecord } from '../../../test/support/fake-reader-db'
import { JwtStrategy } from '../auth/strategies/jwt.strategy'
import { MigrationService } from '../database/migration.service'
import { POSTGRES_CLIENT } from '../database/postgres.module'
import { FIREBASE_KEY_SET } from '../readers/firebase-token.verifier'
import { CommentsModule } from './comments.module'
import { CommentsService } from './comments.service'

const PROJECT = 'blich-test-project'
const READER_EMAIL = 'ada@example.com'
const GUEST_EMAIL = 'private-guest@example.test'
const ARTICLE = '7f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f11'
const OTHER_ARTICLE = '7f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f12'
const DRAFT_ARTICLE = '7f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f13'
const PROJECT_ID = '8f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f21'
const DRAFT_PROJECT = '8f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f22'
const UNKNOWN = '00000000-0000-4000-8000-000000000000'
const ADMIN: UserRecord = { id: '11111111-1111-4111-8111-111111111111', email: 'Ada@Example.COM', is_verified: true, role: 'admin' }
const WRITER: UserRecord = { id: '22222222-2222-4222-8222-222222222222', email: 'writer@example.com', is_verified: true, role: 'writer' }
const READER_ACCOUNT: UserRecord = { id: '33333333-3333-4333-8333-333333333333', email: 'registered@example.com', is_verified: true, role: 'reader' }
// Nothing a response says about an author may contain any of these.
const PRIVATE = ['@', 'guest_email', 'guestEmail', 'firebase', 'staff_user_id', 'staffUserId', 'password']

interface Author { id: string; displayName: string; avatarUrl: string | null; isStaff: boolean }
interface Comment { id: string; content: string; status: string; parentId: string | null; user: Author; replies?: Comment[] }

describe('Reader comments HTTP boundaries', () => {
  let app: INestApplication
  let signer: Server
  let issuer: string
  let platformKey: CryptoKey
  let firebaseKey: CryptoKey
  let identities = 0
  const db = new FakeReaderDb()
  const store = new FakeCommentDb(db)
  const config: Record<string, string | undefined> = {}
  const bodies: unknown[] = []

  const http = () => request(app.getHttpServer())
  /** Every response body of a test is kept, to search for what must never be shown. */
  const seen = <T extends { body: unknown }>(response: T): T => {
    bodies.push(response.body)
    return response
  }

  function platformToken(claims: Record<string, unknown>, subject: string, audience: string, expires: string | number = '5m') {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'platform-key' })
      .setSubject(subject)
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime(expires)
      .sign(platformKey)
  }
  const accountToken = (user: UserRecord) =>
    platformToken({ email: user.email, role: user.role, displayName: 'Account' }, user.id, 'blich-api')

  /** Signs a reader in through the real exchange; each call is a new identity unless a uid is given. */
  async function signIn(name = 'Ada Reader', email = READER_EMAIL, uid = `firebase-uid-comments-${++identities}`) {
    const idToken = await new SignJWT({
      name,
      picture: 'https://img.example/ada.png',
      email,
      email_verified: true,
      auth_time: Math.floor(Date.now() / 1000) - 3,
      firebase: { sign_in_provider: 'google.com' },
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'firebase-key' })
      .setIssuer(`https://securetoken.google.com/${PROJECT}`)
      .setAudience(PROJECT)
      .setSubject(uid)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(firebaseKey)
    const response = await http().post('/reader-auth/exchange').send({ idToken })
    expect({ status: response.status, body: response.body }).toMatchObject({ status: 200 })
    return response.body as { access_token: string; reader: Author }
  }

  const post = (token: string | undefined, body: Record<string, unknown>) => {
    const call = http().post('/reader-comments')
    if (token) call.auth(token, { type: 'bearer' })
    return call.send(body).then(seen)
  }
  const patch = (token: string | undefined, id: string, body: Record<string, unknown>) => {
    const call = http().patch('/reader-comments/' + id)
    if (token) call.auth(token, { type: 'bearer' })
    return call.send(body).then(seen)
  }
  const remove = (token: string | undefined, id: string) => {
    const call = http().delete('/reader-comments/' + id)
    if (token) call.auth(token, { type: 'bearer' })
    return call.then(seen)
  }
  const listOf = async (query: string) =>
    seen(await http().get('/comments?status=approved&limit=20&' + query).expect(200)).body as {
      data: Comment[]
      meta: { total: number; totalPages: number }
    }

  beforeAll(async () => {
    const platform = await generateKeyPair('RS256')
    const firebase = await generateKeyPair('RS256')
    platformKey = platform.privateKey
    firebaseKey = firebase.privateKey
    const platformJwk = { ...(await exportJWK(platform.publicKey)), kid: 'platform-key' }
    const firebaseJwk = { ...(await exportJWK(firebase.publicKey)), kid: 'firebase-key', alg: 'RS256' }

    // A loopback jwks-service: publishes the platform key and signs what it is asked to.
    signer = createServer((req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ keys: [platformJwk] }))
        return
      }
      let raw = ''
      req.on('data', chunk => (raw += chunk))
      req.on('end', () => {
        const { sub, audience, ...claims } = JSON.parse(raw)
        void platformToken(claims, sub, audience ?? 'blich-api', '15m').then(token => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ token }))
        })
      })
    })
    await new Promise<void>(resolve => signer.listen(0, '127.0.0.1', resolve))
    issuer = `http://127.0.0.1:${(signer.address() as AddressInfo).port}`
    Object.assign(config, {
      jwksUrl: issuer,
      jwtIssuer: issuer,
      jwtAudience: 'blich-api',
      jwksTokenEndpoint: `${issuer}/token`,
      jwksTokenApiKey: 'test-key',
      firebaseProjectId: PROJECT,
    })

    const module = await Test.createTestingModule({
      imports: [
        AppConfigModule,
        PassportModule,
        ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }]),
        CommentsModule,
      ],
      providers: [JwtStrategy, { provide: APP_GUARD, useClass: ThrottlerGuard }],
    })
      .overrideProvider(AppConfigService)
      .useValue(config)
      .overrideProvider(POSTGRES_CLIENT)
      .useValue(db)
      .overrideProvider(MigrationService)
      .useValue({})
      .overrideProvider(FIREBASE_KEY_SET)
      .useValue(createLocalJWKSet({ keys: [firebaseJwk] }))
      .compile()
    app = module.createNestApplication({ logger: false })
    app.useGlobalPipes(new ZodValidationPipe())
    await app.init()
    // Note: listen on the loopback address by name, as the reader sign-in spec does.
    await app.listen(0, '127.0.0.1')
  })

  afterAll(async () => {
    await app?.close()
    if (signer) {
      await new Promise<void>((resolve, reject) => signer.close(error => (error ? reject(error) : resolve())))
    }
  })

  beforeEach(() => {
    db.readers = []
    db.sessions = []
    db.statements = []
    db.failNext = null
    db.users = [{ ...ADMIN }, { ...WRITER }, { ...READER_ACCOUNT }]
    store.reset()
    store.published.articles = new Set([ARTICLE, OTHER_ARTICLE])
    store.published.projects = new Set([PROJECT_ID])
    bodies.length = 0
    // Each test starts with an empty edit-and-delete limiter and the real clock.
    const service = app.get(CommentsService)
    ;(service as unknown as { changes: Map<string, number[]> }).changes.clear()
    service.now = Date.now
  })

  describe('a signed-in reader', () => {
    it('posts a comment that is approved at once and first on page one, on an article and on a project', async () => {
      store.add({ content: 'Earlier guest words', guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE })
      const session = await signIn('Plain Reader', 'plain@example.com')

      const created = await post(session.access_token, { content: '  First words  ', articleId: ARTICLE })
      expect(created.status).toBe(201)
      expect(created.body).toMatchObject({
        content: 'First words',
        status: 'approved',
        articleId: ARTICLE,
        projectId: null,
        parentId: null,
        userId: null,
        user: { id: session.reader.id, displayName: 'Plain Reader', avatarUrl: 'https://img.example/ada.png', isStaff: false },
      })
      expect(Object.keys(created.body.user).sort()).toEqual(['avatarUrl', 'displayName', 'id', 'isStaff'])
      expect(store.comments.at(-1)).toMatchObject({ reader_id: session.reader.id, user_id: null, guest_name: null, guest_email: null, status: 'approved' })

      const page = await listOf('articleId=' + ARTICLE)
      expect(page.data.map(entry => entry.content)).toEqual(['First words', 'Earlier guest words'])

      const onProject = await post(session.access_token, { content: 'On a project', projectId: PROJECT_ID })
      expect(onProject.status).toBe(201)
      expect((await listOf('projectId=' + PROJECT_ID)).data.map(entry => entry.content)).toEqual(['On a project'])
    })

    it('replies under an approved top-level comment, listed oldest first', async () => {
      const session = await signIn()
      const top = (await post(session.access_token, { content: 'Top', articleId: ARTICLE })).body as Comment
      const one = await post(session.access_token, { content: 'Reply one', articleId: ARTICLE, parentId: top.id })
      const two = await post(session.access_token, { content: 'Reply two', articleId: ARTICLE, parentId: top.id })
      expect(one.status).toBe(201)
      expect(one.body.parentId).toBe(top.id)
      expect(two.status).toBe(201)

      const page = await listOf('articleId=' + ARTICLE)
      expect(page.data).toHaveLength(1)
      expect(page.data[0].replies?.map(reply => reply.content)).toEqual(['Reply one', 'Reply two'])
    })

    it('is refused a reply to a reply, to a comment elsewhere, and to one not approved or missing', async () => {
      const session = await signIn()
      const top = (await post(session.access_token, { content: 'Top', articleId: ARTICLE })).body as Comment
      const reply = (await post(session.access_token, { content: 'Reply', articleId: ARTICLE, parentId: top.id })).body as Comment
      const pending = store.add({ content: 'Held', guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE, status: 'pending' })
      const stored = store.comments.length

      for (const body of [
        { articleId: ARTICLE, parentId: reply.id },
        { articleId: OTHER_ARTICLE, parentId: top.id },
        { projectId: PROJECT_ID, parentId: top.id },
        { articleId: ARTICLE, parentId: pending.id },
        { articleId: ARTICLE, parentId: UNKNOWN },
      ]) {
        const response = await post(session.access_token, { content: 'Nope', ...body })
        expect({ status: response.status, code: response.body.code, body }).toMatchObject({ status: 400, code: 'COMMENT_PARENT_INVALID' })
      }
      expect(store.comments).toHaveLength(stored)
    })

    it('is refused on a draft or unknown article or project', async () => {
      const session = await signIn()
      for (const body of [{ articleId: DRAFT_ARTICLE }, { articleId: UNKNOWN }, { projectId: DRAFT_PROJECT }, { projectId: ARTICLE }]) {
        const response = await post(session.access_token, { content: 'Nope', ...body })
        expect({ status: response.status, body: response.body }).toMatchObject({
          status: 404,
          body: { code: 'COMMENT_TARGET_NOT_FOUND', statusCode: 404 },
        })
      }
      expect(store.comments).toHaveLength(0)
    })

    it('is refused a bad body with 400 before anything is stored', async () => {
      const session = await signIn()
      const before = db.statements.length
      for (const body of [
        { content: '', articleId: ARTICLE },
        { content: '   ', articleId: ARTICLE },
        { content: 'x'.repeat(3001), articleId: ARTICLE },
        { content: 'Both', articleId: ARTICLE, projectId: PROJECT_ID },
        { content: 'Neither' },
        { articleId: ARTICLE },
        { content: 'Unknown field', articleId: ARTICLE, name: 'Guest', email: GUEST_EMAIL },
        { content: 'Chosen author', articleId: ARTICLE, readerId: UNKNOWN },
        { content: 'Bad id', articleId: 'not-a-uuid' },
      ]) {
        const response = await http().post('/reader-comments').auth(session.access_token, { type: 'bearer' }).send(body)
        expect({ status: response.status, body }).toMatchObject({ status: 400 })
      }
      expect(store.comments).toHaveLength(0)
      // Only the guard's reader lookups ran: no comment query at all.
      expect(db.statements.slice(before).every(statement => statement.sql.includes('WHERE r.id = $1'))).toBe(true)

      const longest = await post(session.access_token, { content: 'x'.repeat(3000), articleId: ARTICLE })
      expect(longest.status).toBe(201)
    })

    it('is refused the ninth write in a minute with Retry-After, while another reader still posts', async () => {
      const busy = await signIn('Busy Reader', 'busy@example.com')
      const calm = await signIn('Calm Reader', 'calm@example.com')
      const top = (await post(busy.access_token, { content: 'Write 1', articleId: ARTICLE })).body as Comment
      for (let n = 2; n <= 8; n += 1) {
        const body = n % 2 ? { articleId: ARTICLE } : { articleId: ARTICLE, parentId: top.id }
        expect((await post(busy.access_token, { content: `Write ${n}`, ...body })).status).toBe(201)
      }

      const ninth = await post(busy.access_token, { content: 'Ninth', articleId: ARTICLE })
      expect(ninth.status).toBe(429)
      expect(ninth.body).toMatchObject({ code: 'READER_COMMENT_RATE_LIMITED', statusCode: 429 })
      const wait = Number(ninth.headers['retry-after'])
      expect(wait).toBeGreaterThanOrEqual(1)
      expect(wait).toBeLessThanOrEqual(60)
      expect(store.comments.filter(entry => entry.reader_id === busy.reader.id)).toHaveLength(8)

      expect((await post(calm.access_token, { content: 'Unaffected', articleId: ARTICLE })).status).toBe(201)

      db.advance(61_000)
      expect((await post(busy.access_token, { content: 'After the wait', articleId: ARTICLE })).status).toBe(201)
    })
  })

  describe('a reader changes their own comments', () => {
    const NOT_FOUND = { status: 404, code: 'COMMENT_NOT_FOUND' }
    const answer = (response: { status: number; body: { code?: string } }) => ({
      status: response.status,
      code: response.body.code,
    })

    it('edits the text of a comment and of a reply, and nothing else', async () => {
      const session = await signIn('Plain Reader', 'plain@example.com')
      const top = (await post(session.access_token, { content: 'Top', articleId: ARTICLE })).body as Comment
      const reply = (await post(session.access_token, { content: 'Reply', articleId: ARTICLE, parentId: top.id })).body as Comment
      const before = store.comments.map(entry => ({ ...entry }))

      const edited = await patch(session.access_token, top.id, { content: '  Top, corrected  ' })
      expect(edited.status).toBe(200)
      expect(edited.body).toMatchObject({ id: top.id, content: 'Top, corrected', status: 'approved', parentId: null, user: session.reader })
      const editedReply = await patch(session.access_token, reply.id, { content: 'Reply, corrected' })
      expect(editedReply.status).toBe(200)
      expect(editedReply.body).toMatchObject({ id: reply.id, content: 'Reply, corrected', status: 'approved', parentId: top.id })

      expect(store.comments).toEqual([
        { ...before[0], content: 'Top, corrected' },
        { ...before[1], content: 'Reply, corrected' },
      ])
      const page = await listOf('articleId=' + ARTICLE)
      expect(page.data.map(entry => entry.content)).toEqual(['Top, corrected'])
      expect(page.data[0].replies?.map(entry => entry.content)).toEqual(['Reply, corrected'])
    })

    it('deletes a comment with the replies under it, and a reply alone', async () => {
      const session = await signIn()
      const other = await signIn('Other Reader', 'other@example.com')
      const top = (await post(session.access_token, { content: 'Top', articleId: ARTICLE })).body as Comment
      const kept = (await post(other.access_token, { content: 'Kept', articleId: ARTICLE })).body as Comment
      await post(other.access_token, { content: 'Under top', articleId: ARTICLE, parentId: top.id })
      const ownReply = (await post(session.access_token, { content: 'Own reply', articleId: ARTICLE, parentId: kept.id })).body as Comment

      const reply = await remove(session.access_token, ownReply.id)
      expect(reply.status).toBe(204)
      expect(reply.body).toEqual({})
      expect(store.comments.map(entry => entry.content)).toEqual(['Top', 'Kept', 'Under top'])

      expect((await remove(session.access_token, top.id)).status).toBe(204)
      expect(store.comments.map(entry => entry.content)).toEqual(['Kept'])
      // Gone is gone: a second delete and a late edit get the one answer.
      expect(answer(await remove(session.access_token, top.id))).toEqual(NOT_FOUND)
      expect(answer(await patch(session.access_token, top.id, { content: 'Late' }))).toEqual(NOT_FOUND)
    })

    it("is refused on another reader's, a guest's and an account's comment, with one answer and no change", async () => {
      const session = await signIn()
      const other = await signIn('Other Reader', 'other@example.com')
      const theirs = (await post(other.access_token, { content: 'Theirs', articleId: ARTICLE })).body as Comment
      const guest = store.add({ content: 'Guest words', guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE })
      const account = store.add({ content: 'From the studio', user_id: WRITER.id, article_id: ARTICLE })
      const before = store.comments.map(entry => ({ ...entry }))

      for (const id of [theirs.id, guest.id, account.id, UNKNOWN]) {
        const edit = await patch(session.access_token, id, { content: 'Taken over' })
        expect({ ...answer(edit), statusCode: edit.body.statusCode, id }).toEqual({ ...NOT_FOUND, statusCode: 404, id })
        expect({ ...answer(await remove(session.access_token, id)), id }).toEqual({ ...NOT_FOUND, id })
      }
      expect(store.comments).toEqual(before)
    })

    it('cannot change a status or any other field: such an edit is refused whole', async () => {
      const session = await signIn()
      const own = (await post(session.access_token, { content: 'Mine', articleId: ARTICLE })).body as Comment
      const before = db.statements.length
      for (const body of [
        { content: 'Edited', status: 'pending' },
        { status: 'spam' },
        { content: 'Edited', readerId: UNKNOWN },
        { content: 'Edited', parentId: UNKNOWN },
        { content: 'Edited', articleId: OTHER_ARTICLE },
        { content: 'Edited', createdAt: '2020-01-01T00:00:00.000Z' },
        { content: '' },
        { content: '   ' },
        { content: 'x'.repeat(3001) },
        { content: 42 },
        {},
      ]) {
        expect({ status: (await patch(session.access_token, own.id, body)).status, body }).toMatchObject({ status: 400 })
      }
      expect((await patch(session.access_token, 'not-a-uuid', { content: 'Edited' })).status).toBe(400)
      expect((await remove(session.access_token, 'not-a-uuid')).status).toBe(400)
      // Only the guard's reader lookups ran: no comment statement at all.
      expect(db.statements.slice(before).every(statement => statement.sql.includes('WHERE r.id = $1'))).toBe(true)
      expect(store.comments[0]).toMatchObject({ content: 'Mine', status: 'approved' })

      expect((await patch(session.access_token, own.id, { content: 'x'.repeat(3000) })).status).toBe(200)
    })

    it.each(['rejected', 'spam', 'pending'] as const)(
      'cannot edit or delete their own %s comment, so a moderator\'s decision stays on record',
      async status => {
        const session = await signIn()
        const own = (await post(session.access_token, { content: 'Mine', articleId: ARTICLE })).body as Comment
        await http().put('/comments/' + own.id).auth(await accountToken(ADMIN), { type: 'bearer' }).send({ status }).expect(200)

        expect(answer(await patch(session.access_token, own.id, { content: 'Reworded' }))).toEqual(NOT_FOUND)
        expect(answer(await remove(session.access_token, own.id))).toEqual(NOT_FOUND)
        expect(store.comments).toHaveLength(1)
        expect(store.comments[0]).toMatchObject({ content: 'Mine', status })
      }
    )

    it('works from a second session of the same reader', async () => {
      const first = await signIn('Ada Reader', READER_EMAIL, 'firebase-uid-two-devices')
      const own = (await post(first.access_token, { content: 'From the laptop', articleId: ARTICLE })).body as Comment
      const second = await signIn('Ada Reader', READER_EMAIL, 'firebase-uid-two-devices')
      expect(second.reader.id).toBe(first.reader.id)
      expect(db.sessions).toHaveLength(2)

      const edited = await patch(second.access_token, own.id, { content: 'From the phone' })
      expect(edited.status).toBe(200)
      expect(edited.body.user.id).toBe(first.reader.id)
      expect((await remove(second.access_token, own.id)).status).toBe(204)
      expect(store.comments).toHaveLength(0)
    })

    it('is refused the 21st edit or delete in a minute with Retry-After, while posting and other readers go on', async () => {
      const service = app.get(CommentsService)
      let clock = Date.now()
      service.now = () => clock
      const busy = await signIn('Busy Reader', 'busy@example.com')
      const calm = await signIn('Calm Reader', 'calm@example.com')
      const own = (await post(busy.access_token, { content: 'Mine', articleId: ARTICLE })).body as Comment
      const calmOwn = (await post(calm.access_token, { content: 'Calm', articleId: ARTICLE })).body as Comment
      const spare = (await post(busy.access_token, { content: 'Spare', articleId: ARTICLE })).body as Comment

      // Edits and deletes count together, refused ones too.
      for (let n = 1; n <= 18; n += 1) {
        expect((await patch(busy.access_token, own.id, { content: `Edit ${n}` })).status).toBe(200)
        clock += 1000
      }
      expect((await remove(busy.access_token, spare.id)).status).toBe(204)
      expect((await remove(busy.access_token, UNKNOWN)).status).toBe(404)

      const refusedEdit = await patch(busy.access_token, own.id, { content: 'Edit 21' })
      expect(refusedEdit.status).toBe(429)
      expect(refusedEdit.body).toMatchObject({ code: 'READER_COMMENT_RATE_LIMITED', statusCode: 429 })
      // The oldest change was 18 seconds ago.
      expect(refusedEdit.headers['retry-after']).toBe('42')
      const refusedDelete = await remove(busy.access_token, own.id)
      expect(refusedDelete.status).toBe(429)
      expect(refusedDelete.headers['retry-after']).toBe('42')
      expect(store.comments.find(entry => entry.id === own.id)?.content).toBe('Edit 18')

      // The posting limit is another count, and another reader has their own.
      expect((await post(busy.access_token, { content: 'Still posting', articleId: ARTICLE })).status).toBe(201)
      expect((await patch(calm.access_token, calmOwn.id, { content: 'Unaffected' })).status).toBe(200)

      clock += 42_000
      expect((await patch(busy.access_token, own.id, { content: 'After the wait' })).status).toBe(200)
    })
  })

  describe('reader and CMS identities do not cross', () => {
    it('refuses reader-comments without a session: no token, an expired token, a reader who is gone', async () => {
      const session = await signIn()
      const expired = await platformToken({ role: 'reader' }, session.reader.id, 'blich-reader', Math.floor(Date.now() / 1000) - 30)
      for (const token of [undefined, 'malformed', expired]) {
        const response = await post(token, { content: 'Nope', articleId: ARTICLE })
        expect({ status: response.status, code: response.body.code }).toEqual({ status: 401, code: 'READER_AUTH_REQUIRED' })
      }
      store.deleteReader(session.reader.id)
      const gone = await post(session.access_token, { content: 'Nope', articleId: ARTICLE })
      expect({ status: gone.status, code: gone.body.code }).toEqual({ status: 401, code: 'READER_AUTH_REQUIRED' })
      expect(store.comments).toHaveLength(0)
    })

    it('refuses a CMS token on reader-comments, for every role', async () => {
      for (const account of [ADMIN, WRITER, READER_ACCOUNT]) {
        const response = await post(await accountToken(account), { content: 'As staff', articleId: ARTICLE })
        expect({ status: response.status, code: response.body.code }).toEqual({ status: 401, code: 'READER_AUTH_REQUIRED' })
      }
      // Edit and delete as well: not even an admin, not even on the account's own comment.
      const reader = await signIn('Plain Reader', 'plain@example.com')
      const readers = (await post(reader.access_token, { content: 'A reader wrote this', articleId: ARTICLE })).body as Comment
      const accounts = store.add({ content: 'From the studio', user_id: WRITER.id, article_id: ARTICLE })
      for (const account of [ADMIN, WRITER, READER_ACCOUNT]) {
        const token = await accountToken(account)
        for (const id of [readers.id, accounts.id]) {
          for (const response of [await patch(token, id, { content: 'As staff' }), await remove(token, id)]) {
            expect({ status: response.status, code: response.body.code }).toEqual({ status: 401, code: 'READER_AUTH_REQUIRED' })
          }
        }
      }
      for (const response of [await patch(undefined, readers.id, { content: 'Nobody' }), await remove(undefined, readers.id)]) {
        expect({ status: response.status, code: response.body.code }).toEqual({ status: 401, code: 'READER_AUTH_REQUIRED' })
      }
      expect(store.comments.map(entry => entry.content)).toEqual(['A reader wrote this', 'From the studio'])
      store.comments = []
      // A reader token minted for the CMS audience is still a CMS token.
      const session = await signIn()
      const wrongAudience = await platformToken({ role: 'reader' }, session.reader.id, 'blich-api')
      expect((await post(wrongAudience, { content: 'Nope', articleId: ARTICLE })).status).toBe(401)
      expect(store.comments).toHaveLength(0)
    })

    it('refuses a reader token on every account comment write', async () => {
      const session = await signIn()
      const own = (await post(session.access_token, { content: 'Mine', articleId: ARTICLE })).body as Comment
      const calls = [
        http().post('/comments').send({ content: 'As a reader', articleId: ARTICLE }),
        http().put('/comments/' + own.id).send({ content: 'Edited' }),
        http().put('/comments/' + own.id).send({ status: 'spam' }),
        http().delete('/comments/' + own.id),
      ]
      for (const call of calls) {
        const response = seen(await call.auth(session.access_token, { type: 'bearer' }))
        expect({ status: response.status, code: response.body.code }).toEqual({ status: 401, code: 'AUTHENTICATION_ERROR' })
      }
      expect(store.comments).toHaveLength(1)
      expect(store.comments[0]).toMatchObject({ content: 'Mine', status: 'approved' })
    })

    it('refuses an account with the reader role on all three account writes, old comments staying', async () => {
      const old = store.add({ content: 'From before', user_id: READER_ACCOUNT.id, article_id: ARTICLE })
      const token = await accountToken(READER_ACCOUNT)
      const calls = [
        http().post('/comments').send({ content: 'Without Firebase', articleId: ARTICLE }),
        http().put('/comments/' + old.id).send({ content: 'Edited' }),
        http().delete('/comments/' + old.id),
      ]
      for (const call of calls) {
        expect(seen(await call.auth(token, { type: 'bearer' })).status).toBe(403)
      }
      expect(store.comments).toEqual([old])
      expect((await listOf('articleId=' + ARTICLE)).data[0]).toMatchObject({ content: 'From before', user: { isStaff: false } })
    })

    it.each([['writer', WRITER], ['admin', ADMIN]] as const)(
      'lets a %s account comment as before, shown with the staff marker',
      async (_role, account) => {
        const token = await accountToken(account)
        const created = seen(
          await http().post('/comments').auth(token, { type: 'bearer' }).send({ content: 'From the studio', articleId: ARTICLE })
        )
        expect(created.status).toBe(201)
        expect(created.body).toMatchObject({ userId: account.id, status: 'approved', user: { id: account.id, isStaff: true } })

        const reply = await http()
          .post('/comments')
          .auth(token, { type: 'bearer' })
          .send({ content: 'Reply', articleId: ARTICLE, parentId: created.body.id })
          .expect(201)
        // The one-level rule holds for accounts too.
        await http()
          .post('/comments')
          .auth(token, { type: 'bearer' })
          .send({ content: 'Too deep', articleId: ARTICLE, parentId: reply.body.id })
          .expect(400)
      }
    )
  })

  describe('guest commenting', () => {
    it('has no route any more', async () => {
      for (const target of ['articles', 'projects']) {
        const id = target === 'articles' ? ARTICLE : PROJECT_ID
        const response = seen(
          await http()
            .post(`/comments/guest/${target}/${id}`)
            .send({ name: 'Guest Reader', email: GUEST_EMAIL, comment: 'Guest text' })
        )
        expect(response.status).toBe(404)
      }
      expect(store.comments).toHaveLength(0)
    })

    it('still shows an approved guest comment with its name, no avatar, no marker and no email', async () => {
      const guest = store.add({ content: 'Guest words', guest_name: 'Guest Name', guest_email: GUEST_EMAIL, article_id: ARTICLE })
      store.add({ content: 'Held guest words', guest_name: 'Held', guest_email: GUEST_EMAIL, article_id: ARTICLE, status: 'pending' })

      const page = await listOf('articleId=' + ARTICLE)
      expect(page.data).toHaveLength(1)
      expect(page.data[0]).toMatchObject({ content: 'Guest words', userId: null })
      expect(page.data[0].user).toEqual({ id: guest.id, displayName: 'Guest Name', avatarUrl: null, isStaff: false })
      const one = seen(await http().get('/comments/' + guest.id).expect(200))
      expect(one.body.user).toEqual(page.data[0].user)
    })
  })

  describe('the staff marker', () => {
    it('is on a recognised staff reader, and gone on the next read once the account is demoted, unverified or deleted', async () => {
      // The reader's sign-in email matches the admin CMS account (in another letter case).
      const staff = await signIn('Ada Staff', READER_EMAIL)
      const plain = await signIn('Plain Reader', 'plain@example.com')
      expect(staff.reader.isStaff).toBe(true)
      const created = await post(staff.access_token, { content: 'From staff', articleId: ARTICLE })
      expect(created.body.user).toEqual({ ...staff.reader, isStaff: true })
      await post(plain.access_token, { content: 'From a reader', articleId: ARTICLE })

      const marks = async () =>
        Object.fromEntries((await listOf('articleId=' + ARTICLE)).data.map(entry => [entry.content, entry.user.isStaff]))
      expect(await marks()).toEqual({ 'From staff': true, 'From a reader': false })

      const account = db.users.find(user => user.id === ADMIN.id) as UserRecord
      account.role = 'reader'
      expect(await marks()).toEqual({ 'From staff': false, 'From a reader': false })
      account.role = 'writer'
      expect((await marks())['From staff']).toBe(true)
      account.is_verified = false
      expect((await marks())['From staff']).toBe(false)

      db.deleteUser(ADMIN.id)
      const after = await listOf('articleId=' + ARTICLE)
      expect(after.data.map(entry => [entry.content, entry.user.isStaff])).toEqual([
        ['From a reader', false],
        ['From staff', false],
      ])
      // The reader is still a reader and can still write.
      expect((await post(staff.access_token, { content: 'Still here', articleId: ARTICLE })).status).toBe(201)
    })
  })

  describe('moderation by the CMS', () => {
    it('still lists by status and changes a status, for reader comments as for any other', async () => {
      const session = await signIn()
      const comment = (await post(session.access_token, { content: 'To be hidden', articleId: ARTICLE })).body as Comment
      const admin = await accountToken(ADMIN)

      await http().put('/comments/' + comment.id).auth(admin, { type: 'bearer' }).send({ status: 'spam' }).expect(200)
      expect((await listOf('articleId=' + ARTICLE)).data).toEqual([])
      const spam = seen(await http().get('/comments?status=spam').auth(admin, { type: 'bearer' }).expect(200))
      expect(spam.body.data.map((entry: Comment) => entry.id)).toEqual([comment.id])
      expect(spam.body.data[0].user).toEqual(session.reader)

      await http().put('/comments/' + comment.id).auth(admin, { type: 'bearer' }).send({ status: 'approved' }).expect(200)
      expect((await listOf('articleId=' + ARTICLE)).data.map(entry => entry.id)).toEqual([comment.id])
    })

    it('still lets an admin delete a comment, and a writer only their own', async () => {
      const session = await signIn()
      const comment = (await post(session.access_token, { content: 'To be removed', articleId: ARTICLE }))
        .body as Comment
      await http()
        .delete('/comments/' + comment.id)
        .auth(await accountToken(WRITER), { type: 'bearer' })
        .expect(403)
      expect(store.comments).toHaveLength(1)
      const removed = await http()
        .delete('/comments/' + comment.id)
        .auth(await accountToken(ADMIN), { type: 'bearer' })
        .expect(200)
      expect(removed.body).toEqual({ message: 'Comment deleted successfully' })
      expect(store.comments).toHaveLength(0)
    })

    it('pages the public list at the size asked for', async () => {
      for (let n = 1; n <= 21; n += 1) {
        store.add({ content: `c${n}`, guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE })
      }
      const first = await listOf('articleId=' + ARTICLE)
      expect(first.data).toHaveLength(20)
      expect(first.data[0].content).toBe('c21')
      expect(first.meta).toMatchObject({ total: 21, totalPages: 2 })
      expect((await listOf('articleId=' + ARTICLE + '&page=2')).data.map(entry => entry.content)).toEqual(['c1'])
    })
  })

  describe('the admin moderation list', () => {
    interface Row {
      id: string
      content: string
      status: string
      createdAt: string
      parentId: string | null
      articleId: string | null
      projectId: string | null
      author: { kind: string; displayName: string; avatarUrl: string | null; isStaff: boolean }
    }
    const moderation = (token: string | undefined, query = '') => {
      const call = http().get('/comments/moderation' + query)
      if (token) call.auth(token, { type: 'bearer' })
      return call.then(seen)
    }
    const rows = async (query = '') => {
      const response = await moderation(await accountToken(ADMIN), query)
      expect(response.status).toBe(200)
      return response.body as { data: Row[]; meta: Record<string, unknown> }
    }
    const setStatus = (token: string, id: string, status: string) =>
      http().put('/comments/' + id).auth(token, { type: 'bearer' }).send({ status }).then(seen)

    it('lists comments and replies alike as one flat list, newest first, with the author kind', async () => {
      const writer = db.users.find(user => user.id === WRITER.id) as UserRecord
      Object.assign(writer, { display_name: 'Wendy Writer', avatar_url: 'https://img.example/wendy.png' })
      const plain = await signIn('Plain Reader', 'plain@example.com')
      const staff = await signIn('Ada Staff', READER_EMAIL)
      const guest = store.add({ content: 'Guest words', guest_name: 'Guest Name', guest_email: GUEST_EMAIL, project_id: PROJECT_ID })
      const top = (await post(plain.access_token, { content: 'Reader words', articleId: ARTICLE })).body as Comment
      const reply = (await post(staff.access_token, { content: 'Staff reply', articleId: ARTICLE, parentId: top.id })).body as Comment
      const account = store.add({ content: 'From the studio', user_id: WRITER.id, article_id: ARTICLE, parent_id: top.id })
      const old = store.add({ content: 'From before', user_id: READER_ACCOUNT.id, article_id: ARTICLE })

      const page = await rows('?status=approved&page=1&limit=20')
      expect(page.data.map(row => row.content)).toEqual([
        'From before',
        'From the studio',
        'Staff reply',
        'Reader words',
        'Guest words',
      ])
      expect(page.meta).toEqual({ page: 1, limit: 20, total: 5, totalPages: 1, hasNext: false, hasPrev: false })
      expect(page.data[4]).toEqual({
        id: guest.id,
        content: 'Guest words',
        status: 'approved',
        createdAt: guest.created_at.toISOString(),
        parentId: null,
        articleId: null,
        projectId: PROJECT_ID,
        author: { kind: 'guest', displayName: 'Guest Name', avatarUrl: null, isStaff: false },
      })
      expect(page.data[3]).toMatchObject({
        id: top.id,
        parentId: null,
        articleId: ARTICLE,
        projectId: null,
        author: { kind: 'reader', displayName: 'Plain Reader', avatarUrl: 'https://img.example/ada.png', isStaff: false },
      })
      expect(page.data[2]).toMatchObject({
        id: reply.id,
        parentId: top.id,
        author: { kind: 'reader', displayName: 'Ada Staff', isStaff: true },
      })
      expect(page.data[1]).toMatchObject({
        id: account.id,
        parentId: top.id,
        author: { kind: 'account', displayName: 'Wendy Writer', avatarUrl: 'https://img.example/wendy.png', isStaff: true },
      })
      expect(page.data[0]).toMatchObject({ id: old.id, author: { kind: 'account', isStaff: false } })

      // Each row says exactly this much, and about the author name, avatar, kind and marker only.
      for (const row of page.data) {
        expect(Object.keys(row).sort()).toEqual(['articleId', 'author', 'content', 'createdAt', 'id', 'parentId', 'projectId', 'status'])
        expect(Object.keys(row.author).sort()).toEqual(['avatarUrl', 'displayName', 'isStaff', 'kind'])
      }
      // No email, no Firebase id, no staff link, and no author id of any kind.
      const text = JSON.stringify(page).toLowerCase()
      for (const secret of [...PRIVATE, ADMIN.email, READER_EMAIL, GUEST_EMAIL, WRITER.email, ADMIN.id, WRITER.id, plain.reader.id, staff.reader.id]) {
        expect(text, secret).not.toContain(secret.toLowerCase())
      }
    })

    it('filters by status, lists every status without one, and pages at the size asked for', async () => {
      for (let n = 1; n <= 21; n += 1) {
        store.add({ content: `c${n}`, guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE, status: 'pending' })
      }
      store.add({ content: 'Junk', guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE, status: 'spam' })
      // A comment on a draft is listed too: the list is not the public page.
      store.add({ content: 'On a draft', user_id: WRITER.id, article_id: DRAFT_ARTICLE, status: 'rejected' })

      const first = await rows('?status=pending')
      expect(first.data).toHaveLength(20)
      expect(first.data[0].content).toBe('c21')
      expect(first.meta).toMatchObject({ page: 1, limit: 20, total: 21, totalPages: 2, hasNext: true, hasPrev: false })
      const second = await rows('?status=pending&page=2')
      expect(second.data.map(row => row.content)).toEqual(['c1'])
      expect(second.meta).toMatchObject({ hasNext: false, hasPrev: true })
      expect((await rows('?status=pending&limit=100')).data).toHaveLength(21)

      expect((await rows('?status=spam')).data.map(row => row.content)).toEqual(['Junk'])
      expect((await rows('?status=rejected')).data.map(row => row.content)).toEqual(['On a draft'])
      expect((await rows('?status=approved')).data).toEqual([])
      expect((await rows('?limit=100')).meta).toMatchObject({ total: 23 })
    })

    it('is for a verified admin only: 403 for a writer and a reader-role account, 401 for a reader token or none', async () => {
      store.add({ content: 'Guest words', guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE })
      const session = await signIn()
      const before = db.statements.length
      const refused: [string, string | undefined, number][] = [
        ['a writer', await accountToken(WRITER), 403],
        ['a reader-role account', await accountToken(READER_ACCOUNT), 403],
        ['a reader token', session.access_token, 401],
        ['a malformed token', 'malformed', 401],
        ['no token', undefined, 401],
      ]
      for (const [who, token, status] of refused) {
        const response = await moderation(token, '?status=approved')
        expect({ who, status: response.status }).toEqual({ who, status })
        expect(response.body).not.toHaveProperty('data')
      }
      // Nothing was read from the comments for any of them.
      expect(db.statements.slice(before).some(statement => statement.sql.includes('FROM comments'))).toBe(false)

      // An admin whose account is no longer verified, or no longer an admin, is turned away at once.
      const admin = await accountToken(ADMIN)
      expect((await moderation(admin)).status).toBe(200)
      const account = db.users.find(user => user.id === ADMIN.id) as UserRecord
      account.is_verified = false
      expect((await moderation(admin)).status).toBe(403)
      account.is_verified = true
      account.role = 'writer'
      expect((await moderation(admin)).status).toBe(403)
    })

    it('refuses a bad query with 400 before anything is read', async () => {
      const admin = await accountToken(ADMIN)
      const before = db.statements.length
      for (const query of [
        '?status=published',
        '?status=',
        '?status=approved&status=spam',
        '?limit=101',
        '?limit=0',
        '?limit=abc',
        '?page=0',
        '?page=1.5',
        '?articleId=' + ARTICLE,
        '?userId=' + ADMIN.id,
      ]) {
        const response = await moderation(admin, query)
        expect({ query, status: response.status }).toEqual({ query, status: 400 })
      }
      expect(db.statements.slice(before).some(statement => statement.sql.includes('FROM comments'))).toBe(false)
    })

    it.each(['rejected', 'spam'] as const)(
      "takes a reader's reply marked %s off the public page and lists it under that status",
      async status => {
        const session = await signIn()
        const top = (await post(session.access_token, { content: 'Top', articleId: ARTICLE })).body as Comment
        const reply = (await post(session.access_token, { content: 'Reply', articleId: ARTICLE, parentId: top.id })).body as Comment
        const admin = await accountToken(ADMIN)

        expect((await setStatus(admin, reply.id, status)).status).toBe(200)
        const page = await listOf('articleId=' + ARTICLE)
        expect(page.data.map(entry => entry.content)).toEqual(['Top'])
        expect(page.data[0].replies).toEqual([])
        expect((await http().get('/comments/' + reply.id)).status).toBe(404)
        expect((await rows('?status=' + status)).data).toMatchObject([
          { id: reply.id, parentId: top.id, status, author: { kind: 'reader' } },
        ])
        expect((await rows('?status=approved')).data.map(row => row.id)).toEqual([top.id])

        // A reply stays in the CMS list when its parent is the one taken down.
        expect((await setStatus(admin, reply.id, 'approved')).status).toBe(200)
        expect((await setStatus(admin, top.id, status)).status).toBe(200)
        expect((await listOf('articleId=' + ARTICLE)).data).toEqual([])
        expect((await rows('?status=approved')).data.map(row => row.id)).toEqual([reply.id])
        expect((await rows('?status=' + status)).data.map(row => row.id)).toEqual([top.id])
      }
    )

    it("refuses a writer's and a reader-role account's status change with 403, the status staying", async () => {
      const session = await signIn()
      const readers = (await post(session.access_token, { content: 'A reader wrote this', articleId: ARTICLE })).body as Comment
      const own = store.add({ content: 'From the studio', user_id: WRITER.id, article_id: ARTICLE })
      const held = store.add({ content: 'Held', guest_name: 'Guest', guest_email: GUEST_EMAIL, article_id: ARTICLE, status: 'pending' })

      for (const account of [WRITER, READER_ACCOUNT]) {
        const token = await accountToken(account)
        for (const [id, status] of [[readers.id, 'spam'], [readers.id, 'rejected'], [own.id, 'rejected'], [held.id, 'approved']]) {
          const response = await setStatus(token, id, status)
          expect({ role: account.role, id, status: response.status }).toEqual({ role: account.role, id, status: 403 })
        }
      }
      // A writer cannot slip a status in beside an edit of their own text either.
      const mixed = await http()
        .put('/comments/' + own.id)
        .auth(await accountToken(WRITER), { type: 'bearer' })
        .send({ content: 'Edited', status: 'spam' })
      expect(mixed.status).toBe(403)
      expect(store.comments.map(entry => [entry.content, entry.status])).toEqual([
        ['A reader wrote this', 'approved'],
        ['From the studio', 'approved'],
        ['Held', 'pending'],
      ])
      expect((await setStatus(await accountToken(ADMIN), readers.id, 'bogus')).status).toBe(400)
    })
  })

  it('never shows an email, a Firebase id, the staff link or the linked account in any response', async () => {
    const staff = await signIn('Ada Staff', READER_EMAIL, 'firebase-uid-private')
    const plain = await signIn('Plain Reader', 'plain@example.com')
    store.add({ content: 'Guest words', guest_name: 'Guest Name', guest_email: GUEST_EMAIL, article_id: ARTICLE })
    const top = await post(staff.access_token, { content: 'From staff', articleId: ARTICLE })
    await post(plain.access_token, { content: 'A reply', articleId: ARTICLE, parentId: top.body.id })
    await http()
      .post('/comments')
      .auth(await accountToken(WRITER), { type: 'bearer' })
      .send({ content: 'From an account', articleId: ARTICLE })
      .then(seen)
    await post(plain.access_token, { content: 'Refused', articleId: DRAFT_ARTICLE })
    await post(plain.access_token, { content: 'Refused', articleId: ARTICLE, parentId: UNKNOWN })
    await post(undefined, { content: 'Refused', articleId: ARTICLE })
    const page = await listOf('articleId=' + ARTICLE)
    seen(await http().get('/comments/' + top.body.id).expect(200))
    seen(await http().get('/comments?status=approved').auth(await accountToken(ADMIN), { type: 'bearer' }).expect(200))
    const moderated = seen(await http().get('/comments/moderation').auth(await accountToken(ADMIN), { type: 'bearer' }).expect(200))
    expect(moderated.body.data).toHaveLength(4)

    expect(page.data).toHaveLength(3)
    expect(bodies.length).toBeGreaterThanOrEqual(10)
    const text = JSON.stringify(bodies)
    for (const secret of [...PRIVATE, 'firebase-uid-private', ADMIN.email, READER_EMAIL, GUEST_EMAIL]) {
      expect(text.toLowerCase(), secret).not.toContain(secret.toLowerCase())
    }
    // The staff reader is known by the reader id, never by the linked account's.
    expect(page.data.find(entry => entry.content === 'From staff')?.user.id).toBe(staff.reader.id)
    expect(text).not.toContain(ADMIN.id)
    for (const entry of [...page.data, ...page.data.flatMap(item => item.replies ?? [])]) {
      expect(Object.keys(entry.user).sort()).toEqual(['avatarUrl', 'displayName', 'id', 'isStaff'])
    }
  })
})
