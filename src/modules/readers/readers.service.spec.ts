import { Logger } from '@nestjs/common'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ReaderEmailUnverifiedError,
  ReaderSignInUnavailableError,
  ReaderTokenInvalidError,
} from '../../common/errors'
import { hashToken } from '../../common/utils/crypto.util'
import { FakeReaderDb, type UserRecord } from '../../../test/support/fake-reader-db'
import type { FirebaseTokenVerifier, VerifiedFirebaseIdentity } from './firebase-token.verifier'
import type { ReaderTokenIssuer } from './reader-token.issuer'
import { ReadersService } from './readers.service'

const DAY_MS = 86_400_000
const SECRET_UID = 'firebase-uid-SECRET'
const SECRET_EMAIL = 'ada@example.com'
const ID_TOKEN = 'firebase-id-token-SECRET'

describe('ReadersService', () => {
  let db: FakeReaderDb
  let service: ReadersService
  let identity: VerifiedFirebaseIdentity
  const verify = vi.fn()
  const issue = vi.fn()
  let logged: string[]

  beforeEach(() => {
    vi.restoreAllMocks()
    verify.mockReset()
    issue.mockReset()
    db = new FakeReaderDb()
    identity = { uid: SECRET_UID, name: 'Ada Reader', avatarUrl: 'https://img.example/ada.png', email: SECRET_EMAIL }
    verify.mockImplementation(async () => identity)
    issue.mockImplementation(async (reader: { id: string }) => `access-for-${reader.id}`)
    logged = []
    for (const level of ['log', 'warn', 'error'] as const) {
      vi.spyOn(Logger.prototype, level).mockImplementation((...parts: unknown[]) => {
        logged.push(`${level}: ${parts.map(String).join(' ')}`)
      })
    }
    service = new ReadersService(
      db as never,
      { verify } as unknown as FirebaseTokenVerifier,
      { issue } as unknown as ReaderTokenIssuer
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const signInLines = () => logged.filter(line => line.includes('reader_sign_in '))

  describe('exchange', () => {
    it('creates the reader and a session on a first sign-in and logs one ok line', async () => {
      const result = await service.exchange(ID_TOKEN)

      expect(db.readers).toHaveLength(1)
      expect(result.reader).toEqual({
        id: db.readers[0].id,
        displayName: 'Ada Reader',
        avatarUrl: 'https://img.example/ada.png',
        isStaff: false,
      })
      expect(result.access_token).toBe(`access-for-${db.readers[0].id}`)
      expect(result.refresh_token).toMatch(/^[0-9a-f]{64}$/)
      expect(db.sessions).toHaveLength(1)
      expect(db.sessions[0].refresh_token_hash).toBe(hashToken(result.refresh_token as string))
      expect(db.sessions[0].expires_at).toBe(db.clock + 30 * DAY_MS)
      expect(signInLines()).toEqual([
        `log: reader_sign_in outcome=ok reason=ok platform_caused=false reader_id=${db.readers[0].id}`,
      ])
    })

    it('stores only a hash of the refresh token', async () => {
      const result = await service.exchange(ID_TOKEN)
      const written = JSON.stringify(db.statements.map(statement => statement.params))
      expect(written).not.toContain(result.refresh_token)
    })

    it('keeps a returning reader, their name and their other sessions, and replaces the avatar', async () => {
      const first = await service.exchange(ID_TOKEN)
      identity = { uid: SECRET_UID, name: 'Renamed At Google', avatarUrl: null, email: SECRET_EMAIL }
      const second = await service.exchange(ID_TOKEN)

      expect(second.reader.id).toBe(first.reader.id)
      expect(second.reader.displayName).toBe('Ada Reader')
      expect(second.reader.avatarUrl).toBeNull()
      expect(db.readers).toHaveLength(1)
      expect(db.sessions).toHaveLength(2)
      await expect(service.refresh(first.refresh_token as string)).resolves.toBeTruthy()
    })

    it('lets a returning reader in when the token carries no name', async () => {
      const first = await service.exchange(ID_TOKEN)
      identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
      const second = await service.exchange(ID_TOKEN)
      expect(second.reader.id).toBe(first.reader.id)
    })

    it('refuses a first sign-in without a name and creates nothing', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({
        code: 'READER_NAME_REQUIRED',
        status: 422,
      })
      expect(db.readers).toHaveLength(0)
      expect(db.sessions).toHaveLength(0)
      expect(signInLines()).toEqual([
        'warn: reader_sign_in outcome=refused reason=READER_NAME_REQUIRED platform_caused=false',
      ])
    })

    it('creates a first-time reader without a token name under the name they typed', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
      const result = await service.exchange(ID_TOKEN, '  Ada\u200B Typed\u202E  ')

      expect(result.reader).toEqual({
        id: db.readers[0].id,
        displayName: 'Ada Typed',
        avatarUrl: null,
        isStaff: false,
      })
      expect(db.readers).toHaveLength(1)
      expect(db.sessions).toHaveLength(1)
      expect(signInLines()).toEqual([
        `log: reader_sign_in outcome=ok reason=ok platform_caused=false reader_id=${db.readers[0].id}`,
      ])
    })

    it.each([[''], ['   '], ['\u200B\u202E\u0000'], [undefined]])(
      'refuses a typed name with nothing to show and creates nothing (%#)',
      async typed => {
        identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
        await expect(service.exchange(ID_TOKEN, typed)).rejects.toMatchObject({
          code: 'READER_NAME_REQUIRED',
          status: 422,
        })
        expect(db.readers).toHaveLength(0)
        expect(db.sessions).toHaveLength(0)
      }
    )

    it('asks once: the second exchange with a name creates the reader the first one refused', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({ code: 'READER_NAME_REQUIRED' })
      const created = await service.exchange(ID_TOKEN, 'Ada Typed')
      const again = await service.exchange(ID_TOKEN)

      expect(again.reader).toEqual(created.reader)
      expect(db.readers).toHaveLength(1)
    })

    it('ignores a typed name for a reader who already exists', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
      const first = await service.exchange(ID_TOKEN, 'Ada Typed')
      const second = await service.exchange(ID_TOKEN, 'Someone Else')

      expect(second.reader.id).toBe(first.reader.id)
      expect(second.reader.displayName).toBe('Ada Typed')
      expect(db.readers).toHaveLength(1)
      expect(db.readers[0].display_name).toBe('Ada Typed')
    })

    it('ignores a typed name for an existing reader who signed in with Google', async () => {
      const first = await service.exchange(ID_TOKEN)
      const second = await service.exchange(ID_TOKEN, 'Typed Over Google')
      expect(second.reader.id).toBe(first.reader.id)
      expect(db.readers[0].display_name).toBe('Ada Reader')
    })

    it('uses the token name, not the typed one, when a new reader has both', async () => {
      const result = await service.exchange(ID_TOKEN, 'Typed Name')
      expect(result.reader.displayName).toBe('Ada Reader')
      expect(db.readers[0].display_name).toBe('Ada Reader')
    })

    it('never logs a typed name', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null, email: SECRET_EMAIL }
      await service.exchange(ID_TOKEN, 'Typed-Name-SECRET')
      db.failNext = new Error('connection lost')
      await service.exchange(ID_TOKEN, 'Typed-Name-SECRET').catch(() => undefined)
      expect(logged.join('\n')).not.toContain('Typed-Name-SECRET')
    })

    it.each([
      [new ReaderEmailUnverifiedError(), 'READER_EMAIL_UNVERIFIED'],
      [new ReaderTokenInvalidError(), 'READER_TOKEN_INVALID'],
    ])('passes a verifier refusal through, creates nothing and logs it once (%#)', async (refusal, code) => {
      verify.mockRejectedValue(refusal)
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({ code })
      expect(db.statements).toHaveLength(0)
      expect(issue).not.toHaveBeenCalled()
      expect(signInLines()).toEqual([
        `warn: reader_sign_in outcome=refused reason=${code} platform_caused=false`,
      ])
    })

    it('marks an unreachable token signer as platform-caused and leaves no session', async () => {
      issue.mockRejectedValue(new ReaderSignInUnavailableError())
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
        status: 503,
      })
      expect(db.sessions).toHaveLength(0)
      expect(signInLines()).toEqual([
        `error: reader_sign_in outcome=failed reason=READER_SIGN_IN_UNAVAILABLE platform_caused=true reader_id=${db.readers[0].id}`,
      ])
    })

    it('marks a database failure as platform-caused', async () => {
      db.failNext = new Error(`connection lost while handling ${SECRET_UID}`)
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
      })
      expect(signInLines()).toEqual([
        'error: reader_sign_in outcome=failed reason=READER_SIGN_IN_UNAVAILABLE platform_caused=true',
      ])
    })

    it('treats an unexpected verifier error as a platform failure', async () => {
      verify.mockRejectedValue(new TypeError('boom'))
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
      })
    })

    it('never logs an email, a token or a Firebase uid', async () => {
      const ok = await service.exchange(ID_TOKEN)
      verify.mockRejectedValueOnce(new ReaderEmailUnverifiedError(`unverified: ${SECRET_EMAIL}`))
      await service.exchange(ID_TOKEN).catch(() => undefined)
      db.failNext = new Error(`duplicate key (firebase_uid)=(${SECRET_UID}) while comparing ${SECRET_EMAIL}`)
      await service.exchange(ID_TOKEN).catch(() => undefined)
      issue.mockRejectedValueOnce(new Error(`signer rejected ${ID_TOKEN}`))
      await service.exchange(ID_TOKEN).catch(() => undefined)
      await service.refresh(ok.refresh_token as string)

      const everything = logged.join('\n')
      expect(signInLines()).toHaveLength(4)
      for (const secret of [SECRET_EMAIL, SECRET_UID, ID_TOKEN, ok.refresh_token, ok.access_token]) {
        expect(everything).not.toContain(secret)
      }
    })

    it('refuses the sixth verified attempt for one identity inside a minute, with a wait', async () => {
      vi.useFakeTimers({ now: 1_800_000_000_000 })
      try {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await service.exchange(ID_TOKEN)
          vi.advanceTimersByTime(1000)
        }
        const refused = await service.exchange(ID_TOKEN).catch((error: unknown) => error)
        expect(refused).toMatchObject({
          code: 'READER_SIGN_IN_RATE_LIMITED',
          status: 429,
          retryAfterSeconds: 55,
        })
        expect(db.sessions).toHaveLength(5)
        expect(signInLines().at(-1)).toBe(
          'warn: reader_sign_in outcome=refused reason=READER_SIGN_IN_RATE_LIMITED platform_caused=false'
        )

        identity = { uid: 'another-uid', name: 'Someone Else', avatarUrl: null, email: SECRET_EMAIL }
        await expect(service.exchange(ID_TOKEN)).resolves.toBeTruthy()

        identity = { uid: SECRET_UID, name: 'Ada Reader', avatarUrl: null, email: SECRET_EMAIL }
        vi.advanceTimersByTime(56_000)
        await expect(service.exchange(ID_TOKEN)).resolves.toBeTruthy()
      } finally {
        vi.useRealTimers()
      }
    })

    it('does not count attempts whose token failed verification', async () => {
      verify.mockRejectedValue(new ReaderTokenInvalidError())
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await service.exchange(ID_TOKEN).catch(() => undefined)
      }
      verify.mockImplementation(async () => identity)
      await expect(service.exchange(ID_TOKEN)).resolves.toBeTruthy()
    })
  })

  describe('refresh', () => {
    it('rotates the token and moves the expiry 30 days out', async () => {
      const session = await service.exchange(ID_TOKEN)
      db.advance(10 * DAY_MS)
      const renewed = await service.refresh(session.refresh_token as string)

      expect(renewed.refresh_token).toMatch(/^[0-9a-f]{64}$/)
      expect(renewed.refresh_token).not.toBe(session.refresh_token)
      expect(renewed.reader.id).toBe(session.reader.id)
      expect(db.sessions).toHaveLength(1)
      expect(db.sessions[0].expires_at).toBe(db.clock + 30 * DAY_MS)
      expect(db.sessions[0].refresh_token_hash).toBe(hashToken(renewed.refresh_token as string))
    })

    it('answers a caller that lost the rotation race with an access token only', async () => {
      const session = await service.exchange(ID_TOKEN)
      const winner = await service.refresh(session.refresh_token as string)
      db.advance(59_000)
      const loser = await service.refresh(session.refresh_token as string)

      expect(loser.refresh_token).toBeNull()
      expect(loser.access_token).toBe(`access-for-${session.reader.id}`)
      expect(db.sessions[0].refresh_token_hash).toBe(hashToken(winner.refresh_token as string))
    })

    it('gives exactly one of two simultaneous renewals a new refresh token', async () => {
      const session = await service.exchange(ID_TOKEN)
      let release!: () => void
      const bothIssuing = new Promise<void>(resolve => {
        release = resolve
      })
      let calls = 0
      issue.mockImplementation(async () => {
        calls += 1
        if (calls === 2) release()
        await bothIssuing
        return 'renewed-access'
      })

      const outcomes = await Promise.all([
        service.refresh(session.refresh_token as string),
        service.refresh(session.refresh_token as string),
      ])
      const rotated = outcomes.filter(outcome => outcome.refresh_token !== null)
      expect(rotated).toHaveLength(1)
      expect(outcomes.every(outcome => outcome.access_token === 'renewed-access')).toBe(true)
      expect(db.sessions[0].refresh_token_hash).toBe(hashToken(rotated[0].refresh_token as string))
    })

    it('refuses a token that was replaced more than 60 seconds ago', async () => {
      const session = await service.exchange(ID_TOKEN)
      await service.refresh(session.refresh_token as string)
      db.advance(61_000)
      await expect(service.refresh(session.refresh_token as string)).rejects.toMatchObject({
        code: 'READER_SESSION_INVALID',
        status: 401,
      })
    })

    it('refuses an unknown token', async () => {
      await expect(service.refresh('never-issued')).rejects.toMatchObject({
        code: 'READER_SESSION_INVALID',
      })
      expect(issue).not.toHaveBeenCalled()
    })

    it('refuses a session after 30 days without a visit, and a new sign-in works', async () => {
      const session = await service.exchange(ID_TOKEN)
      db.advance(30 * DAY_MS + 1000)
      await expect(service.refresh(session.refresh_token as string)).rejects.toMatchObject({
        code: 'READER_SESSION_INVALID',
      })
      const again = await service.exchange(ID_TOKEN)
      expect(again.reader.id).toBe(session.reader.id)
      expect(db.sessions).toHaveLength(1)
    })

    it('keeps the session when the token signer is unreachable during renewal', async () => {
      const session = await service.exchange(ID_TOKEN)
      issue.mockRejectedValueOnce(new ReaderSignInUnavailableError())
      await expect(service.refresh(session.refresh_token as string)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
        status: 503,
      })
      await expect(service.refresh(session.refresh_token as string)).resolves.toMatchObject({
        reader: { id: session.reader.id },
      })
    })
  })

  describe('signOut', () => {
    it('deletes the session so it can no longer be renewed, and leaves other sessions alone', async () => {
      const phone = await service.exchange(ID_TOKEN)
      const laptop = await service.exchange(ID_TOKEN)
      await expect(service.signOut(phone.refresh_token as string)).resolves.toEqual({ success: true })

      await expect(service.refresh(phone.refresh_token as string)).rejects.toMatchObject({
        code: 'READER_SESSION_INVALID',
      })
      await expect(service.refresh(laptop.refresh_token as string)).resolves.toBeTruthy()
    })

    it('ends the session when the browser still holds the token replaced a moment ago', async () => {
      const session = await service.exchange(ID_TOKEN)
      const renewed = await service.refresh(session.refresh_token as string)
      await service.signOut(session.refresh_token as string)
      await expect(service.refresh(renewed.refresh_token as string)).rejects.toMatchObject({
        code: 'READER_SESSION_INVALID',
      })
    })

    it('does not let a token replaced long ago end the current session', async () => {
      const session = await service.exchange(ID_TOKEN)
      const renewed = await service.refresh(session.refresh_token as string)
      db.advance(61_000)
      await service.signOut(session.refresh_token as string)
      await expect(service.refresh(renewed.refresh_token as string)).resolves.toBeTruthy()
    })

    it('removes expired sessions of every reader at the next sign-in', async () => {
      await service.exchange(ID_TOKEN)
      db.advance(30 * DAY_MS + 1000)
      identity = { uid: 'another-uid', name: 'Someone Else', avatarUrl: null, email: SECRET_EMAIL }
      await service.exchange(ID_TOKEN)
      expect(db.sessions).toHaveLength(1)
    })

    it('succeeds for an unknown token and when the database is down', async () => {
      await expect(service.signOut('never-issued')).resolves.toEqual({ success: true })
      db.failNext = new Error('connection lost')
      await expect(service.signOut('never-issued')).resolves.toEqual({ success: true })
    })
  })

  describe('staff recognition', () => {
    const WRITER_ID = '11111111-1111-4111-8111-111111111111'
    const account = (overrides: Partial<UserRecord> = {}): UserRecord => ({
      id: WRITER_ID,
      email: SECRET_EMAIL,
      is_verified: true,
      role: 'writer',
      ...overrides,
    })
    const link = () => db.readers[0].staff_user_id

    it.each([
      ['a writer', account()],
      ['an admin', account({ role: 'admin' })],
      ['an account whose email differs only in letter case', account({ email: 'Ada@Example.COM' })],
    ])('reports %s as staff from the exchange, the refresh and the reader read', async (_label, user) => {
      db.users = [user]
      const session = await service.exchange(ID_TOKEN)
      expect(session.reader.isStaff).toBe(true)
      expect(link()).toBe(WRITER_ID)

      const renewed = await service.refresh(session.refresh_token as string)
      expect(renewed.reader.isStaff).toBe(true)
      const late = await service.refresh(session.refresh_token as string)
      expect(late.refresh_token).toBeNull()
      expect(late.reader.isStaff).toBe(true)
      await expect(service.findReader(session.reader.id)).resolves.toMatchObject({ isStaff: true })
    })

    it('matches a sign-in email typed in another letter case than the account has', async () => {
      db.users = [account()]
      identity = { ...identity, email: 'ADA@EXAMPLE.COM' }
      await expect(service.exchange(ID_TOKEN)).resolves.toMatchObject({ reader: { isStaff: true } })
    })

    it('reports a reader with no CMS account as not staff and leaves the link empty', async () => {
      db.users = [account({ email: 'someone-else@example.com' })]
      const session = await service.exchange(ID_TOKEN)
      expect(session.reader.isStaff).toBe(false)
      expect(link()).toBeNull()
      await expect(service.findReader(session.reader.id)).resolves.toMatchObject({ isStaff: false })
    })

    it.each([
      ['has the reader role', account({ role: 'reader' })],
      ['is not verified', account({ is_verified: false })],
      ['is an unverified admin', account({ role: 'admin', is_verified: false })],
    ])('does not link a matching CMS account that %s', async (_label, user) => {
      db.users = [user]
      const session = await service.exchange(ID_TOKEN)
      expect(session.reader.isStaff).toBe(false)
      expect(link()).toBeNull()
      const renewed = await service.refresh(session.refresh_token as string)
      expect(renewed.reader.isStaff).toBe(false)
    })

    it('links the staff account when a reader account shares the email in another letter case', async () => {
      db.users = [
        account({ id: '00000000-0000-4000-8000-000000000001', email: 'ADA@example.com', role: 'reader' }),
        account(),
      ]
      await service.exchange(ID_TOKEN)
      expect(link()).toBe(WRITER_ID)
    })

    it.each([
      ['demoted to reader', (user: UserRecord) => void (user.role = 'reader')],
      ['no longer verified', (user: UserRecord) => void (user.is_verified = false)],
    ])('stops reporting staff on the next read once the account is %s, with no new sign-in', async (_label, change) => {
      const user = account()
      db.users = [user]
      const session = await service.exchange(ID_TOKEN)
      expect(session.reader.isStaff).toBe(true)

      change(user)
      await expect(service.findReader(session.reader.id)).resolves.toMatchObject({ isStaff: false })
      const renewed = await service.refresh(session.refresh_token as string)
      expect(renewed.reader.isStaff).toBe(false)
      expect(db.sessions).toHaveLength(1)

      // The link itself is only rewritten at a sign-in; the answer follows the account.
      user.role = 'admin'
      user.is_verified = true
      await expect(service.findReader(session.reader.id)).resolves.toMatchObject({ isStaff: true })
    })

    it('empties the link when the account is deleted and keeps the reader signed in', async () => {
      db.users = [account()]
      const session = await service.exchange(ID_TOKEN)
      db.deleteUser(WRITER_ID)

      expect(link()).toBeNull()
      await expect(service.findReader(session.reader.id)).resolves.toEqual({
        ...session.reader,
        isStaff: false,
      })
      const renewed = await service.refresh(session.refresh_token as string)
      expect(renewed.reader).toEqual({ ...session.reader, isStaff: false })
      expect(renewed.refresh_token).toEqual(expect.any(String))
    })

    it('clears the link at the next sign-in once the CMS email no longer matches', async () => {
      const user = account()
      db.users = [user]
      const first = await service.exchange(ID_TOKEN)
      user.email = 'ada.moved@example.com'
      // Until that sign-in the link stands, as the account is still a verified writer.
      await expect(service.findReader(first.reader.id)).resolves.toMatchObject({ isStaff: true })

      const second = await service.exchange(ID_TOKEN)
      expect(second.reader.id).toBe(first.reader.id)
      expect(second.reader.isStaff).toBe(false)
      expect(link()).toBeNull()
      const stillOpen = await service.refresh(first.refresh_token as string)
      expect(stillOpen.reader.isStaff).toBe(false)
    })

    it('reports a reader promoted after signing in as staff only from their next sign-in', async () => {
      const user = account({ role: 'reader' })
      db.users = [user]
      const before = await service.exchange(ID_TOKEN)
      user.role = 'writer'

      await expect(service.findReader(before.reader.id)).resolves.toMatchObject({ isStaff: false })
      const renewed = await service.refresh(before.refresh_token as string)
      expect(renewed.reader.isStaff).toBe(false)

      const after = await service.exchange(ID_TOKEN)
      expect(after.reader.isStaff).toBe(true)
      await expect(service.findReader(before.reader.id)).resolves.toMatchObject({ isStaff: true })
    })

    it('fails the sign-in as a platform failure when the comparison fails, and writes nothing', async () => {
      db.failNext = new Error(`could not read users for ${SECRET_EMAIL}`)
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
        status: 503,
      })
      expect(db.readers).toHaveLength(0)
      expect(db.sessions).toHaveLength(0)
      expect(issue).not.toHaveBeenCalled()
      expect(signInLines()).toEqual([
        'error: reader_sign_in outcome=failed reason=READER_SIGN_IN_UNAVAILABLE platform_caused=true',
      ])
    })

    it('leaves a returning staff reader exactly as they were when the comparison fails', async () => {
      const user = account()
      db.users = [user]
      const first = await service.exchange(ID_TOKEN)
      user.email = 'ada.moved@example.com'
      db.failNext = new Error('connection lost')
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
      })
      expect(link()).toBe(WRITER_ID)
      expect(db.sessions).toHaveLength(1)
      await expect(service.findReader(first.reader.id)).resolves.toMatchObject({ isStaff: true })
    })

    it('sets the link in the statement that writes the reader, and stores the email nowhere', async () => {
      db.users = [account()]
      await service.exchange(ID_TOKEN)
      await service.exchange(ID_TOKEN)

      const writes = db.statements.filter(statement => /(UPDATE|INSERT INTO) readers/.test(statement.sql))
      expect(writes.map(statement => /(UPDATE|INSERT INTO) readers/.exec(statement.sql)?.[1])).toEqual([
        'UPDATE',
        'INSERT INTO',
        'UPDATE',
      ])
      for (const { sql, params } of writes) {
        expect(sql).toMatch(/staff_user_id = \$3::uuid|NOW\(\), \$4::uuid\)/)
        expect(params.at(-1)).toBe(WRITER_ID)
      }
      expect(JSON.stringify([db.readers, db.sessions])).not.toContain(SECRET_EMAIL)
    })

    it('compares the email in memory: no query receives it as a parameter or in its text', async () => {
      db.users = [account({ email: 'Ada@Example.COM' })]
      const session = await service.exchange(ID_TOKEN)
      await service.exchange(ID_TOKEN)
      await service.refresh(session.refresh_token as string)
      await service.findReader(session.reader.id)
      identity = { ...identity, uid: 'link-first-uid', name: null }
      await service.exchange(ID_TOKEN).catch(() => undefined)
      await service.exchange(ID_TOKEN, 'Ada Typed')

      expect(db.statements.length).toBeGreaterThan(8)
      expect(JSON.stringify(db.statements).toLowerCase()).not.toContain(SECRET_EMAIL.toLowerCase())
      const staffReads = db.statements.filter(statement => statement.sql.includes('SELECT id, email FROM users'))
      expect(staffReads).toHaveLength(4)
      for (const { sql, params } of staffReads) {
        expect(params).toEqual([])
        expect(sql).not.toContain('$')
        expect(sql).toMatch(/WHERE is_verified AND role IN \('writer', 'admin'\)\s+ORDER BY id/)
      }
    })

    it('links the account with the lowest id when two staff accounts match', async () => {
      const lower = '00000000-0000-4000-8000-000000000002'
      db.users = [account(), account({ id: lower, email: 'ADA@EXAMPLE.COM', role: 'admin' })]
      await service.exchange(ID_TOKEN)
      expect(link()).toBe(lower)
    })

    it('reads every reader through the join on the staff link, with the verified and role conditions', async () => {
      const session = await service.exchange(ID_TOKEN)
      db.statements = []
      await service.findReader(session.reader.id)
      await service.refresh(session.refresh_token as string)

      const findReader = db.statements.find(statement => statement.sql.includes('WHERE r.id = $1'))
      const findSession = db.statements.find(statement => statement.sql.includes('SELECT s.id AS session_id'))
      for (const read of [findReader, findSession]) {
        const sql = read?.sql.replace(/\s+/g, ' ') ?? ''
        expect(sql).toContain('(u.id IS NOT NULL) AS is_staff')
        expect(sql).toContain(
          "LEFT JOIN users u ON u.id = r.staff_user_id AND u.is_verified AND u.role IN ('writer', 'admin')"
        )
        expect(sql).not.toMatch(/u\.(email|role|id)\s*(,|AS\b)/)
      }
      expect(findReader?.sql.replace(/\s+/g, ' ')).toContain('FROM readers r LEFT JOIN users u')
      expect(findSession?.sql.replace(/\s+/g, ' ')).toContain('JOIN readers r ON r.id = s.reader_id LEFT JOIN users u')
    })

    it('hands the token issuer nothing about the linked account', async () => {
      db.users = [account({ role: 'admin' })]
      await service.exchange(ID_TOKEN)
      const handed = JSON.stringify(issue.mock.calls)
      for (const secret of [WRITER_ID, SECRET_EMAIL, 'admin', 'staff_user_id']) {
        expect(handed).not.toContain(secret)
      }
    })

    it('never logs the linked account id, its role or the email', async () => {
      const user = account({ role: 'admin' })
      db.users = [user]
      const session = await service.exchange(ID_TOKEN)
      await service.refresh(session.refresh_token as string)
      await service.findReader(session.reader.id)
      user.role = 'reader'
      await service.exchange(ID_TOKEN)
      db.failNext = new Error(`users row ${WRITER_ID} admin ${SECRET_EMAIL}`)
      await service.exchange(ID_TOKEN).catch(() => undefined)
      db.failNext = new Error(`users row ${WRITER_ID} admin ${SECRET_EMAIL}`)
      await service.refresh(session.refresh_token as string).catch(() => undefined)

      const everything = logged.join('\n')
      expect(signInLines()).toHaveLength(3)
      for (const secret of [WRITER_ID, SECRET_EMAIL, 'admin', 'writer', 'staff']) {
        expect(everything.toLowerCase()).not.toContain(secret.toLowerCase())
      }
    })
  })

  describe('findReader', () => {
    it('returns the public reader fields or null', async () => {
      const session = await service.exchange(ID_TOKEN)
      await expect(service.findReader(session.reader.id)).resolves.toEqual(session.reader)
      await expect(service.findReader('00000000-0000-4000-8000-000000000000')).resolves.toBeNull()
    })
  })
})
