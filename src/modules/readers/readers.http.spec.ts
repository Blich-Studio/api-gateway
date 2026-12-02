import { Controller, Get, Logger, Module, UseGuards, type INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { PassportModule } from '@nestjs/passport'
import { Test } from '@nestjs/testing'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import { createServer, type Server } from 'node:http'
import { type AddressInfo } from 'node:net'
import { createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { ZodValidationPipe } from 'nestjs-zod'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppConfigModule, AppConfigService } from '../../common/config'
import { FakeReaderDb, type UserRecord } from '../../../test/support/fake-reader-db'
import { AuthController } from '../auth/controllers/auth.controller'
import { AuthService } from '../auth/services/auth.service'
import { JwtStrategy } from '../auth/strategies/jwt.strategy'
import { MigrationService } from '../database/migration.service'
import { POSTGRES_CLIENT } from '../database/postgres.module'
import { CurrentReader, type CurrentReaderPrincipal } from './current-reader.decorator'
import { FIREBASE_KEY_SET } from './firebase-token.verifier'
import { ReaderAuthGuard } from './reader-auth.guard'
import { ReadersModule } from './readers.module'

const PROJECT = 'blich-test-project'
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000'
const EMAIL = 'ada@example.com'
// The sign-in limit is kept per identity in memory, so every test signs in as someone new.
let UID = 'firebase-uid-http-0'
let identities = 0

// Stands in for a later module (commenting) that requires a signed-in reader.
@Controller('reader-only')
class ReaderOnlyController {
  @Get()
  @UseGuards(ReaderAuthGuard)
  read(@CurrentReader() reader: CurrentReaderPrincipal) {
    return reader
  }
}

@Module({ imports: [ReadersModule], controllers: [ReaderOnlyController] })
class ReaderConsumerModule {}

describe('Reader sign-in HTTP boundaries', () => {
  let app: INestApplication
  let signer: Server
  let issuer: string
  let platformKey: CryptoKey
  let firebaseKey: CryptoKey
  let signerDown = false
  const db = new FakeReaderDb()
  const config: Record<string, string | undefined> = {}

  const http = () => request(app.getHttpServer())
  const now = () => Math.floor(Date.now() / 1000)

  function firebaseToken(overrides: Record<string, unknown> = {}, uid = UID): Promise<string> {
    return new SignJWT({
      name: 'Ada Reader',
      picture: 'https://img.example/ada.png',
      email: EMAIL,
      email_verified: true,
      auth_time: now() - 3,
      firebase: { sign_in_provider: 'google.com' },
      ...overrides,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'firebase-key' })
      .setIssuer(`https://securetoken.google.com/${PROJECT}`)
      .setAudience(PROJECT)
      .setSubject(uid)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(firebaseKey)
  }

  function platformToken(
    claims: Record<string, unknown>,
    subject: string,
    audience: string | string[],
    expires: string | number = '5m'
  ): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'platform-key' })
      .setSubject(subject)
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime(expires)
      .sign(platformKey)
  }

  async function signIn(uid = UID) {
    const response = await http()
      .post('/reader-auth/exchange')
      .send({ idToken: await firebaseToken({}, uid) })
    // Note: the answer is part of the failure, so a refused sign-in names its reason.
    expect({ status: response.status, body: response.body }).toMatchObject({ status: 200 })
    return response.body as {
      access_token: string
      refresh_token: string
      reader: { id: string; displayName: string; avatarUrl: string | null; isStaff: boolean }
    }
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
        if (signerDown) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'down' }))
          return
        }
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
        ReaderConsumerModule,
      ],
      controllers: [AuthController],
      providers: [
        AuthService,
        JwtStrategy,
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: POSTGRES_CLIENT, useValue: db },
      ],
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
    // Note: listen on the loopback address by name. Left to supertest, the app
    // listens on every address at a random port, and another spec's loopback
    // server bound to 127.0.0.1 at the same port then receives these requests.
    await app.listen(0, '127.0.0.1')
  })

  afterAll(async () => {
    await app?.close()
    if (signer) {
      await new Promise<void>((resolve, reject) =>
        signer.close(error => (error ? reject(error) : resolve()))
      )
    }
  })

  beforeEach(() => {
    UID = `firebase-uid-http-${++identities}`
    db.readers = []
    db.users = []
    db.sessions = []
    db.statements = []
    db.fallback = null
    db.failNext = null
    signerDown = false
    config.firebaseProjectId = PROJECT
  })

  describe('exchange', () => {
    it('creates a reader and returns a session without any email or Firebase id', async () => {
      const body = await signIn()

      expect(Object.keys(body).sort()).toEqual(['access_token', 'reader', 'refresh_token'])
      expect(body.reader).toEqual({
        id: db.readers[0].id,
        displayName: 'Ada Reader',
        avatarUrl: 'https://img.example/ada.png',
        isStaff: false,
      })
      expect(JSON.stringify(body)).not.toContain(EMAIL)
      expect(JSON.stringify(body)).not.toContain(UID)
      expect(JSON.stringify(db.statements)).not.toContain(EMAIL)
    })

    it('issues a reader token with audience blich-reader, role reader and no email', async () => {
      const body = await signIn()
      const claims = decodeJwt(body.access_token)
      expect(claims.aud).toBe('blich-reader')
      expect(claims.sub).toBe(body.reader.id)
      expect(claims.role).toBe('reader')
      expect(claims.displayName).toBe('Ada Reader')
      expect(claims).not.toHaveProperty('email')
    })

    it.each([
      ['an unverified email', { email_verified: false }, 403, 'READER_EMAIL_UNVERIFIED'],
      [
        'an unverified password account',
        { email_verified: false, firebase: { sign_in_provider: 'password' } },
        403,
        'READER_EMAIL_UNVERIFIED',
      ],
      [
        'a provider that is not allowed',
        { firebase: { sign_in_provider: 'github.com' } },
        403,
        'READER_PROVIDER_NOT_ALLOWED',
      ],
      ['an old sign-in', { auth_time: Math.floor(Date.now() / 1000) - 3600 }, 401, 'READER_TOKEN_INVALID'],
      ['no name', { name: undefined }, 422, 'READER_NAME_REQUIRED'],
    ])('refuses %s and creates no reader or session', async (_label, overrides, status, code) => {
      const response = await http()
        .post('/reader-auth/exchange')
        .send({ idToken: await firebaseToken(overrides) })
        .expect(status)
      expect(response.body).toMatchObject({ code, statusCode: status })
      expect(Object.keys(response.body).sort()).toEqual(['code', 'message', 'statusCode'])
      expect(db.readers).toHaveLength(0)
      expect(db.sessions).toHaveLength(0)
    })

    describe('emailed link and the typed display name', () => {
      // What Firebase issues for a sign-in by emailed link: a proven email, no name, no picture.
      const linkToken = (overrides: Record<string, unknown> = {}, uid = UID) =>
        firebaseToken(
          {
            name: undefined,
            picture: undefined,
            firebase: { sign_in_provider: 'password', identities: { email: [EMAIL] } },
            ...overrides,
          },
          uid
        )
      const exchange = (body: Record<string, unknown>) => http().post('/reader-auth/exchange').send(body)

      it('asks a first-time reader for a name, then signs them in under the name they give', async () => {
        const idToken = await linkToken()
        const asked = await exchange({ idToken }).expect(422)
        expect(asked.body).toMatchObject({ code: 'READER_NAME_REQUIRED', statusCode: 422 })
        expect(db.readers).toHaveLength(0)
        expect(db.sessions).toHaveLength(0)

        const signedIn = await exchange({ idToken, displayName: '  Ada Typed  ' }).expect(200)
        expect(signedIn.body.reader).toEqual({
          id: db.readers[0].id,
          displayName: 'Ada Typed',
          avatarUrl: null,
          isStaff: false,
        })
        expect(decodeJwt(signedIn.body.access_token).displayName).toBe('Ada Typed')
        expect(JSON.stringify(signedIn.body)).not.toContain(EMAIL)
        expect(JSON.stringify(signedIn.body)).not.toContain(UID)
        expect(JSON.stringify(db.statements)).not.toContain(EMAIL)
      })

      it('does not ask a returning reader again and keeps their name, whatever is sent', async () => {
        const first = await exchange({ idToken: await linkToken(), displayName: 'Ada Typed' }).expect(200)
        const plain = await exchange({ idToken: await linkToken() }).expect(200)
        const renamed = await exchange({ idToken: await linkToken(), displayName: 'Other' }).expect(200)

        expect(plain.body.reader).toEqual(first.body.reader)
        expect(renamed.body.reader).toEqual(first.body.reader)
        expect(db.readers).toHaveLength(1)
        expect(db.sessions).toHaveLength(3)
      })

      it('is one reader whichever method came first, as long as Firebase reports one identity', async () => {
        const google = await signIn()
        const byLink = await exchange({ idToken: await linkToken(), displayName: 'Typed' }).expect(200)
        expect(byLink.body.reader.id).toBe(google.reader.id)
        expect(byLink.body.reader.displayName).toBe('Ada Reader')

        const other = 'firebase-uid-link-first'
        const linkFirst = await exchange({
          idToken: await linkToken({}, other),
          displayName: 'Link First',
        }).expect(200)
        const thenGoogle = await signIn(other)
        expect(thenGoogle.reader.id).toBe(linkFirst.body.reader.id)
        expect(thenGoogle.reader.displayName).toBe('Link First')
        expect(db.readers).toHaveLength(2)
      })

      it('keeps the Google name when a new reader also sends one', async () => {
        const response = await exchange({ idToken: await firebaseToken(), displayName: 'Typed' }).expect(200)
        expect(response.body.reader.displayName).toBe('Ada Reader')
      })

      it.each([[''], ['   '], ['\u200B\u202E']])(
        'refuses a name with nothing to show as READER_NAME_REQUIRED (%#)',
        async displayName => {
          const response = await exchange({ idToken: await linkToken(), displayName }).expect(422)
          expect(response.body.code).toBe('READER_NAME_REQUIRED')
          expect(db.readers).toHaveLength(0)
        }
      )

      it.each([
        ['over 100 characters', 'x'.repeat(101)],
        ['over the raw limit', '\u200B'.repeat(401)],
        ['not a string', 42],
      ])('rejects a name that is %s with 400 before any work is done', async (_label, displayName) => {
        const response = await exchange({ idToken: await linkToken(), displayName }).expect(400)
        expect(JSON.stringify(response.body)).not.toContain(EMAIL)
        expect(db.statements).toHaveLength(0)
      })

      it('accepts a name of exactly 100 characters, counted after cleaning', async () => {
        const displayName = ` ${'🦊'.repeat(100)}\u200B `
        const response = await exchange({ idToken: await linkToken(), displayName }).expect(200)
        expect(response.body.reader.displayName).toBe('🦊'.repeat(100))
      })

      it('refuses the link once the name prompt has outlasted the sign-in window, creating nothing', async () => {
        const idToken = await linkToken({ auth_time: now() - 11 * 60 - 5 })
        const response = await exchange({ idToken, displayName: 'Too Late' }).expect(401)
        expect(response.body.code).toBe('READER_TOKEN_INVALID')
        expect(db.readers).toHaveLength(0)
      })

      it('still refuses an emailed-link or password identity whose email is not proven', async () => {
        const idToken = await linkToken({ email_verified: false })
        const response = await exchange({ idToken, displayName: 'Ada' }).expect(403)
        expect(response.body.code).toBe('READER_EMAIL_UNVERIFIED')
        expect(db.readers).toHaveLength(0)
      })
    })

    it('refuses a token signed by another key, and a platform token, as READER_TOKEN_INVALID', async () => {
      const stranger = await generateKeyPair('RS256')
      const forged = await new SignJWT({ email: EMAIL, email_verified: true, auth_time: now() })
        .setProtectedHeader({ alg: 'RS256', kid: 'firebase-key' })
        .setIssuer(`https://securetoken.google.com/${PROJECT}`)
        .setAudience(PROJECT)
        .setSubject(UID)
        .setExpirationTime('1h')
        .sign(stranger.privateKey)
      const cms = await platformToken({ email: EMAIL, role: 'admin' }, ADMIN_ID, 'blich-api')
      for (const idToken of [forged, cms, 'garbage']) {
        const response = await http().post('/reader-auth/exchange').send({ idToken }).expect(401)
        expect(response.body.code).toBe('READER_TOKEN_INVALID')
      }
      expect(db.readers).toHaveLength(0)
    })

    it('rejects a request without a token before any work is done', async () => {
      await http().post('/reader-auth/exchange').send({}).expect(400)
      expect(db.statements).toHaveLength(0)
    })

    it('answers READER_SIGN_IN_UNAVAILABLE when no Firebase project is configured', async () => {
      config.firebaseProjectId = undefined
      const response = await http()
        .post('/reader-auth/exchange')
        .send({ idToken: await firebaseToken() })
        .expect(503)
      expect(response.body).toMatchObject({ code: 'READER_SIGN_IN_UNAVAILABLE', statusCode: 503 })
    })

    it('answers READER_SIGN_IN_UNAVAILABLE and creates no session when the token signer is down', async () => {
      signerDown = true
      const response = await http()
        .post('/reader-auth/exchange')
        .send({ idToken: await firebaseToken() })
        .expect(503)
      expect(response.body.code).toBe('READER_SIGN_IN_UNAVAILABLE')
      expect(db.sessions).toHaveLength(0)
    })

    it('refuses the sixth attempt for one identity with 429 and Retry-After', async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) await signIn('limited-uid')
      const response = await http()
        .post('/reader-auth/exchange')
        .send({ idToken: await firebaseToken({}, 'limited-uid') })
        .expect(429)
      expect(response.body).toMatchObject({ code: 'READER_SIGN_IN_RATE_LIMITED', statusCode: 429 })
      const wait = Number(response.headers['retry-after'])
      expect(wait).toBeGreaterThan(50)
      expect(wait).toBeLessThanOrEqual(60)
      await signIn('unlimited-uid')
    })
  })

  describe('reader and CMS identities do not cross', () => {
    it('admits a reader token on reader routes and hands the route the reader id', async () => {
      const session = await signIn()
      const me = await http()
        .get('/reader-auth/me')
        .auth(session.access_token, { type: 'bearer' })
        .expect(200)
      expect(me.body).toEqual(session.reader)
      await http()
        .get('/reader-only')
        .auth(session.access_token, { type: 'bearer' })
        .expect(200, { readerId: session.reader.id })
    })

    it('refuses a reader token on a CMS route', async () => {
      const session = await signIn()
      db.fallback = () => [{ userId: ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'admin' }]
      const response = await http()
        .get('/auth/me')
        .auth(session.access_token, { type: 'bearer' })
        .expect(401)
      expect(response.body.code).toBe('AUTHENTICATION_ERROR')
    })

    it('refuses a CMS admin token on reader routes, though the CMS route accepts it', async () => {
      const admin = await platformToken(
        { email: 'admin@example.com', role: 'admin', displayName: 'Admin' },
        ADMIN_ID,
        'blich-api'
      )
      db.fallback = () => [{ userId: ADMIN_ID, email: 'admin@example.com', name: 'Admin', role: 'admin' }]
      await http().get('/auth/me').auth(admin, { type: 'bearer' }).expect(200)

      for (const path of ['/reader-auth/me', '/reader-only']) {
        const response = await http().get(path).auth(admin, { type: 'bearer' }).expect(401)
        expect(response.body).toMatchObject({ code: 'READER_AUTH_REQUIRED', statusCode: 401 })
      }
    })

    it('refuses anything that is not a current reader token as READER_AUTH_REQUIRED', async () => {
      const session = await signIn()
      const readerId = session.reader.id
      const stranger = await generateKeyPair('RS256')
      const candidates: (string | undefined)[] = [
        undefined,
        'malformed',
        await firebaseToken(),
        await platformToken({ role: 'reader' }, readerId, 'blich-reader', now() - 30),
        await platformToken({ role: 'admin' }, readerId, 'blich-reader'),
        await platformToken({ role: 'reader' }, readerId, ['blich-reader', 'blich-api']),
        await platformToken({ role: 'reader' }, 'not-a-uuid', 'blich-reader'),
        await platformToken({ role: 'reader' }, ADMIN_ID, 'blich-reader'),
        await new SignJWT({ role: 'reader' })
          .setProtectedHeader({ alg: 'RS256', kid: 'platform-key' })
          .setSubject(readerId)
          .setIssuer(issuer)
          .setAudience('blich-reader')
          .setExpirationTime('5m')
          .sign(stranger.privateKey),
        await new SignJWT({ role: 'reader' })
          .setProtectedHeader({ alg: 'RS256', kid: 'platform-key' })
          .setSubject(readerId)
          .setIssuer('https://another-issuer.example')
          .setAudience('blich-reader')
          .setExpirationTime('5m')
          .sign(platformKey),
      ]
      for (const token of candidates) {
        const call = http().get('/reader-only')
        if (token) call.auth(token, { type: 'bearer' })
        const response = await call.expect(401)
        expect(response.body.code).toBe('READER_AUTH_REQUIRED')
      }
    })

    it('refuses a valid reader token once the reader row is gone', async () => {
      const session = await signIn()
      db.readers = []
      const response = await http()
        .get('/reader-auth/me')
        .auth(session.access_token, { type: 'bearer' })
        .expect(401)
      expect(response.body.code).toBe('READER_AUTH_REQUIRED')
    })

    it('does not answer "signed out" when the database is unreachable', async () => {
      const session = await signIn()
      db.failNext = new Error('connection lost')
      await http().get('/reader-only').auth(session.access_token, { type: 'bearer' }).expect(503)
    })
  })

  describe('staff recognition', () => {
    const STAFF_ID = '11111111-1111-4111-8111-111111111111'
    const staffAccount = (overrides: Partial<UserRecord> = {}): UserRecord => ({
      id: STAFF_ID,
      // The CMS holds the address in another letter case than the sign-in gives.
      email: 'Ada@Example.COM',
      is_verified: true,
      role: 'admin',
      ...overrides,
    })
    const me = (accessToken: string) =>
      http().get('/reader-auth/me').auth(accessToken, { type: 'bearer' })
    const refresh = (refreshToken: string) => http().post('/reader-auth/refresh').send({ refreshToken })
    let logged: string[]

    beforeEach(() => {
      logged = []
      for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
        vi.spyOn(Logger.prototype, level).mockImplementation((...parts: unknown[]) => {
          logged.push(parts.map(String).join(' '))
        })
      }
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    it.each([['writer'], ['admin']] as const)(
      'reports a verified %s as staff from the exchange, the refresh and me',
      async role => {
        db.users = [staffAccount({ role })]
        const session = await signIn()
        expect(session.reader.isStaff).toBe(true)

        const current = await me(session.access_token).expect(200)
        expect(current.body).toEqual({ ...session.reader, isStaff: true })
        const renewed = await refresh(session.refresh_token).expect(200)
        expect(renewed.body.reader).toEqual({ ...session.reader, isStaff: true })
        const late = await refresh(session.refresh_token).expect(200)
        expect(late.body.refresh_token).toBeNull()
        expect(late.body.reader.isStaff).toBe(true)
      }
    )

    it('reports staff for a reader who signs in by emailed link with the same address', async () => {
      db.users = [staffAccount({ role: 'writer' })]
      const idToken = await firebaseToken({
        name: undefined,
        picture: undefined,
        firebase: { sign_in_provider: 'password', identities: { email: [EMAIL] } },
      })
      const response = await http()
        .post('/reader-auth/exchange')
        .send({ idToken, displayName: 'Ada Typed' })
        .expect(200)
      expect(response.body.reader.isStaff).toBe(true)
    })

    it.each([
      ['no CMS account has the email', staffAccount({ email: 'someone-else@example.com' })],
      ['the matching CMS account has the reader role', staffAccount({ role: 'reader' })],
      ['the matching CMS account is not verified', staffAccount({ is_verified: false })],
    ])('reports not staff and leaves the link empty when %s', async (_label, user) => {
      db.users = [user]
      const session = await signIn()
      expect(session.reader.isStaff).toBe(false)
      expect(db.readers[0].staff_user_id).toBeNull()
      const current = await me(session.access_token).expect(200)
      expect(current.body.isStaff).toBe(false)
      const renewed = await refresh(session.refresh_token).expect(200)
      expect(renewed.body.reader.isStaff).toBe(false)
    })

    it('stops reporting staff once the account is demoted, with no new sign-in', async () => {
      const user = staffAccount()
      db.users = [user]
      const session = await signIn()
      user.role = 'reader'

      const current = await me(session.access_token).expect(200)
      expect(current.body).toEqual({ ...session.reader, isStaff: false })
      const renewed = await refresh(session.refresh_token).expect(200)
      expect(renewed.body.reader.isStaff).toBe(false)
      expect(db.sessions).toHaveLength(1)
    })

    it('keeps the reader signed in, as not staff, once the account is deleted', async () => {
      db.users = [staffAccount()]
      const session = await signIn()
      db.deleteUser(STAFF_ID)

      expect(db.readers[0].staff_user_id).toBeNull()
      const current = await me(session.access_token).expect(200)
      expect(current.body).toEqual({ ...session.reader, isStaff: false })
      const renewed = await refresh(session.refresh_token).expect(200)
      expect(renewed.body.reader.isStaff).toBe(false)
      await http()
        .get('/reader-only')
        .auth(renewed.body.access_token, { type: 'bearer' })
        .expect(200, { readerId: session.reader.id })
    })

    it('clears the link at the next sign-in once the CMS email no longer matches', async () => {
      const user = staffAccount()
      db.users = [user]
      const first = await signIn()
      user.email = 'ada.moved@example.com'
      const second = await signIn()

      expect(second.reader.id).toBe(first.reader.id)
      expect(second.reader.isStaff).toBe(false)
      expect(db.readers[0].staff_user_id).toBeNull()
      const stillOpen = await me(first.access_token).expect(200)
      expect(stillOpen.body.isStaff).toBe(false)
    })

    it('reports a reader promoted after signing in as staff only from their next sign-in', async () => {
      const user = staffAccount({ role: 'reader' })
      db.users = [user]
      const before = await signIn()
      user.role = 'writer'

      const current = await me(before.access_token).expect(200)
      expect(current.body.isStaff).toBe(false)
      const renewed = await refresh(before.refresh_token).expect(200)
      expect(renewed.body.reader.isStaff).toBe(false)

      const after = await signIn()
      expect(after.reader.isStaff).toBe(true)
      const sameSession = await me(before.access_token).expect(200)
      expect(sameSession.body.isStaff).toBe(true)
    })

    it('refuses the reader token of a staff reader on a CMS route, as for any reader', async () => {
      db.users = [staffAccount()]
      const session = await signIn()
      expect(session.reader.isStaff).toBe(true)
      // The CMS lookup would find the admin account if the token ever got that far.
      db.fallback = () => [{ userId: STAFF_ID, email: EMAIL, name: 'Ada', role: 'admin' }]
      const response = await http()
        .get('/auth/me')
        .auth(session.access_token, { type: 'bearer' })
        .expect(401)
      expect(response.body.code).toBe('AUTHENTICATION_ERROR')
      expect(JSON.stringify(response.body)).not.toContain(STAFF_ID)
    })

    it('answers READER_SIGN_IN_UNAVAILABLE when the staff comparison fails, with nothing written', async () => {
      db.users = [staffAccount()]
      db.failNext = new Error(`could not read users for ${EMAIL}`)
      const response = await http()
        .post('/reader-auth/exchange')
        .send({ idToken: await firebaseToken() })
        .expect(503)
      expect(response.body).toMatchObject({ code: 'READER_SIGN_IN_UNAVAILABLE', statusCode: 503 })
      expect(JSON.stringify(response.body)).not.toContain(EMAIL)
      expect(db.readers).toHaveLength(0)
      expect(db.sessions).toHaveLength(0)
    })

    it('keeps the linked account id, its role and the email out of every response, token and log line', async () => {
      db.users = [staffAccount()]
      const session = await signIn()
      const current = await me(session.access_token).expect(200)
      const renewed = await refresh(session.refresh_token).expect(200)
      const late = await refresh(session.refresh_token).expect(200)
      const guarded = await http()
        .get('/reader-only')
        .auth(session.access_token, { type: 'bearer' })
        .expect(200)

      for (const body of [session, current.body, renewed.body, late.body]) {
        const shown = 'reader' in body ? body.reader : body
        expect(Object.keys(shown).sort()).toEqual(['avatarUrl', 'displayName', 'id', 'isStaff'])
      }
      const tokens = [session.access_token, renewed.body.access_token, late.body.access_token]
      for (const token of tokens) {
        const claims = decodeJwt(token)
        expect(claims.aud).toBe('blich-reader')
        expect(claims.role).toBe('reader')
        expect(claims.sub).toBe(session.reader.id)
        expect(Object.keys(claims).sort()).toEqual(['aud', 'displayName', 'exp', 'iss', 'role', 'sub'])
      }

      const seen = JSON.stringify({
        responses: [session, current.body, renewed.body, late.body, guarded.body],
        claims: tokens.map(token => decodeJwt(token)),
        logged,
      }).toLowerCase()
      expect(logged.some(line => line.includes('reader_sign_in outcome=ok'))).toBe(true)
      expect(JSON.stringify(db.statements).toLowerCase()).not.toContain(EMAIL.toLowerCase())
      for (const secret of [STAFF_ID, EMAIL, 'admin', 'staff_user_id', 'staffuserid']) {
        expect(seen).not.toContain(secret.toLowerCase())
      }
    })
  })

  describe('refresh and sign-out', () => {
    it('rotates the session, serves a late caller once, and ends at sign-out', async () => {
      const session = await signIn()
      const renewed = await http()
        .post('/reader-auth/refresh')
        .send({ refreshToken: session.refresh_token })
        .expect(200)
      expect(renewed.body.refresh_token).toMatch(/^[0-9a-f]{64}$/)
      expect(renewed.body.reader).toEqual(session.reader)
      expect(decodeJwt(renewed.body.access_token).aud).toBe('blich-reader')

      const late = await http()
        .post('/reader-auth/refresh')
        .send({ refreshToken: session.refresh_token })
        .expect(200)
      expect(late.body.refresh_token).toBeNull()
      expect(late.body.access_token).toEqual(expect.any(String))

      await http()
        .post('/reader-auth/sign-out')
        .send({ refreshToken: renewed.body.refresh_token })
        .expect(200, { success: true })
      const dead = await http()
        .post('/reader-auth/refresh')
        .send({ refreshToken: renewed.body.refresh_token })
        .expect(401)
      expect(dead.body).toMatchObject({ code: 'READER_SESSION_INVALID', statusCode: 401 })
    })

    it('keeps a reader signed in on two devices, and sign-out on one leaves the other', async () => {
      const deviceA = await signIn()
      const deviceB = await signIn()
      expect(deviceB.reader).toEqual(deviceA.reader)
      expect(db.readers).toHaveLength(1)
      expect(db.sessions).toHaveLength(2)

      const refresh = (refreshToken: string) => http().post('/reader-auth/refresh').send({ refreshToken })
      const renewedA = await refresh(deviceA.refresh_token).expect(200)
      const renewedB = await refresh(deviceB.refresh_token).expect(200)
      expect(renewedA.body.reader.id).toBe(deviceA.reader.id)
      expect(renewedB.body.reader.id).toBe(deviceA.reader.id)

      await http()
        .post('/reader-auth/sign-out')
        .send({ refreshToken: renewedB.body.refresh_token })
        .expect(200, { success: true })
      expect(db.sessions).toHaveLength(1)

      await refresh(renewedB.body.refresh_token).expect(401)
      const stillA = await refresh(renewedA.body.refresh_token).expect(200)
      expect(stillA.body.reader.id).toBe(deviceA.reader.id)
      await http()
        .get('/reader-auth/me')
        .auth(stillA.body.access_token, { type: 'bearer' })
        .expect(200)
    })

    it('answers sign-out with 200 for an unknown token and 401 for an unknown refresh', async () => {
      await http().post('/reader-auth/sign-out').send({ refreshToken: 'unknown' }).expect(200, { success: true })
      const response = await http().post('/reader-auth/refresh').send({ refreshToken: 'unknown' }).expect(401)
      expect(response.body.code).toBe('READER_SESSION_INVALID')
    })
  })
})
