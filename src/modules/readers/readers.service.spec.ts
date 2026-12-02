import { Logger } from '@nestjs/common'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ReaderEmailUnverifiedError,
  ReaderSignInUnavailableError,
  ReaderTokenInvalidError,
} from '../../common/errors'
import { hashToken } from '../../common/utils/crypto.util'
import { FakeReaderDb } from '../../../test/support/fake-reader-db'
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
    identity = { uid: SECRET_UID, name: 'Ada Reader', avatarUrl: 'https://img.example/ada.png' }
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
      identity = { uid: SECRET_UID, name: 'Renamed At Google', avatarUrl: null }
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
      identity = { uid: SECRET_UID, name: null, avatarUrl: null }
      const second = await service.exchange(ID_TOKEN)
      expect(second.reader.id).toBe(first.reader.id)
    })

    it('refuses a first sign-in without a name and creates nothing', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null }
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
      identity = { uid: SECRET_UID, name: null, avatarUrl: null }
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
        identity = { uid: SECRET_UID, name: null, avatarUrl: null }
        await expect(service.exchange(ID_TOKEN, typed)).rejects.toMatchObject({
          code: 'READER_NAME_REQUIRED',
          status: 422,
        })
        expect(db.readers).toHaveLength(0)
        expect(db.sessions).toHaveLength(0)
      }
    )

    it('asks once: the second exchange with a name creates the reader the first one refused', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null }
      await expect(service.exchange(ID_TOKEN)).rejects.toMatchObject({ code: 'READER_NAME_REQUIRED' })
      const created = await service.exchange(ID_TOKEN, 'Ada Typed')
      const again = await service.exchange(ID_TOKEN)

      expect(again.reader).toEqual(created.reader)
      expect(db.readers).toHaveLength(1)
    })

    it('ignores a typed name for a reader who already exists', async () => {
      identity = { uid: SECRET_UID, name: null, avatarUrl: null }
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
      identity = { uid: SECRET_UID, name: null, avatarUrl: null }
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
      db.failNext = new Error(`duplicate key (firebase_uid)=(${SECRET_UID})`)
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

        identity = { uid: 'another-uid', name: 'Someone Else', avatarUrl: null }
        await expect(service.exchange(ID_TOKEN)).resolves.toBeTruthy()

        identity = { uid: SECRET_UID, name: 'Ada Reader', avatarUrl: null }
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
      identity = { uid: 'another-uid', name: 'Someone Else', avatarUrl: null }
      await service.exchange(ID_TOKEN)
      expect(db.sessions).toHaveLength(1)
    })

    it('succeeds for an unknown token and when the database is down', async () => {
      await expect(service.signOut('never-issued')).resolves.toEqual({ success: true })
      db.failNext = new Error('connection lost')
      await expect(service.signOut('never-issued')).resolves.toEqual({ success: true })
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
