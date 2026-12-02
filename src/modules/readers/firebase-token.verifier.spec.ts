import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from 'jose'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AppConfigService } from '../../common/config'
import {
  displayNameFrom,
  FIREBASE_ALLOWED_PROVIDERS,
  FirebaseTokenVerifier,
  isDisplayNameTooLong,
} from './firebase-token.verifier'

const PROJECT = 'blich-test-project'
const ISSUER = `https://securetoken.google.com/${PROJECT}`
const now = () => Math.floor(Date.now() / 1000)

type Claims = Record<string, unknown>

describe('FirebaseTokenVerifier', () => {
  let googleKey: CryptoKey
  let strangerKey: CryptoKey
  let keySet: JWTVerifyGetKey
  let verifier: FirebaseTokenVerifier

  const googleClaims = (overrides: Claims = {}): Claims => ({
    name: 'Ada Reader',
    picture: 'https://lh3.googleusercontent.com/a/ada',
    email: 'ada@example.com',
    email_verified: true,
    auth_time: now() - 5,
    firebase: { sign_in_provider: 'google.com', identities: {} },
    ...overrides,
  })

  function sign(
    claims: Claims,
    options: {
      key?: CryptoKey
      kid?: string
      issuer?: string
      audience?: string
      subject?: string | null
      expires?: number | string
    } = {}
  ): Promise<string> {
    const jwt = new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: options.kid ?? 'google-key' })
      .setIssuer(options.issuer ?? ISSUER)
      .setAudience(options.audience ?? PROJECT)
      .setIssuedAt()
      .setExpirationTime(options.expires ?? '1h')
    if (options.subject !== null) jwt.setSubject(options.subject ?? 'firebase-uid-1')
    return jwt.sign(options.key ?? googleKey)
  }

  const configured = (projectId: string | undefined) =>
    ({ firebaseProjectId: projectId }) as AppConfigService

  beforeAll(async () => {
    const google = await generateKeyPair('RS256')
    const stranger = await generateKeyPair('RS256')
    googleKey = google.privateKey
    strangerKey = stranger.privateKey
    keySet = createLocalJWKSet({
      keys: [{ ...(await exportJWK(google.publicKey)), kid: 'google-key', alg: 'RS256' }],
    })
    verifier = new FirebaseTokenVerifier(configured(PROJECT), keySet)
  })

  it('accepts a verified Google identity and hands on the proven email for the staff comparison', async () => {
    const identity = await verifier.verify(await sign(googleClaims()))
    expect(identity).toEqual({
      uid: 'firebase-uid-1',
      name: 'Ada Reader',
      avatarUrl: 'https://lh3.googleusercontent.com/a/ada',
      email: 'ada@example.com',
    })
  })

  it('hands the email on as the token has it, trimmed, with its letter case kept', async () => {
    const identity = await verifier.verify(await sign(googleClaims({ email: '  Ada@Example.COM ' })))
    expect(identity.email).toBe('Ada@Example.COM')
  })

  it('never hands on an email that is not proven', async () => {
    const unproven = verifier.verify(await sign(googleClaims({ email_verified: false })))
    await expect(unproven).rejects.toMatchObject({ code: 'READER_EMAIL_UNVERIFIED' })
  })

  it('returns no name or avatar when the token has none, and never derives a name from the email', async () => {
    const identity = await verifier.verify(
      await sign(googleClaims({ name: '   ', picture: 'http://insecure.example/a.png' }))
    )
    expect(identity).toEqual({
      uid: 'firebase-uid-1',
      name: null,
      avatarUrl: null,
      email: 'ada@example.com',
    })
  })

  it('removes control, zero-width and direction characters from the name and refuses unsafe avatars', async () => {
    const cleaned = await verifier.verify(
      await sign(googleClaims({ name: 'A\u0000da\u202E Reader\u200B', picture: 'https://x.example/a\u0000b' }))
    )
    expect(cleaned).toMatchObject({ uid: 'firebase-uid-1', name: 'Ada Reader', avatarUrl: null })
    const invisible = await verifier.verify(
      await sign(googleClaims({ name: '\u200B\u200B', picture: 'https://user:pw@x.example/a.png' }))
    )
    expect(invisible).toMatchObject({ uid: 'firebase-uid-1', name: null, avatarUrl: null })
  })

  it('refuses a token naming several audiences, or carrying no issue time', async () => {
    const several = await new SignJWT(googleClaims())
      .setProtectedHeader({ alg: 'RS256', kid: 'google-key' })
      .setIssuer(ISSUER)
      .setAudience([PROJECT, 'another-project'])
      .setSubject('firebase-uid-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(googleKey)
    const undated = await new SignJWT(googleClaims())
      .setProtectedHeader({ alg: 'RS256', kid: 'google-key' })
      .setIssuer(ISSUER)
      .setAudience(PROJECT)
      .setSubject('firebase-uid-1')
      .setExpirationTime('1h')
      .sign(googleKey)
    for (const token of [several, undated]) {
      await expect(verifier.verify(token)).rejects.toMatchObject({ code: 'READER_TOKEN_INVALID' })
    }
  })

  it('reports a failed key refetch as a platform failure even while the key set is fresh', async () => {
    const refetchFails = Object.assign(
      async () => {
        throw new TypeError('fetch failed')
      },
      { fresh: true }
    ) as unknown as JWTVerifyGetKey
    const cached = new FirebaseTokenVerifier(configured(PROJECT), refetchFails)
    await expect(cached.verify(await sign(googleClaims()))).rejects.toMatchObject({
      code: 'READER_SIGN_IN_UNAVAILABLE',
      status: 503,
    })
  })

  it('cuts a long name by character, never through the middle of one', async () => {
    const identity = await verifier.verify(
      await sign(googleClaims({ name: 'x'.repeat(99) + '\u{1F600}\u{1F600}' }))
    )
    expect(identity.name).toBe('x'.repeat(99) + '\u{1F600}')
  })

  it('trims a display name to the stored length', async () => {
    const identity = await verifier.verify(await sign(googleClaims({ name: 'x'.repeat(150) })))
    expect(identity.name).toHaveLength(100)
  })

  it.each([
    ['expired', () => sign(googleClaims(), { expires: now() - 30 })],
    ['signed by another key', () => sign(googleClaims(), { key: strangerKey })],
    ['signed by an unknown key id', () => sign(googleClaims(), { key: strangerKey, kid: 'other' })],
    ['issued for another project (audience)', () => sign(googleClaims(), { audience: 'another-project' })],
    [
      'issued for another project (issuer)',
      () => sign(googleClaims(), { issuer: 'https://securetoken.google.com/another-project' }),
    ],
    ['without a subject', () => sign(googleClaims(), { subject: null })],
    ['with an empty subject', () => sign(googleClaims(), { subject: '' })],
    ['with an oversized subject', () => sign(googleClaims(), { subject: 'u'.repeat(129) })],
    ['without auth_time', () => sign(googleClaims({ auth_time: undefined }))],
    ['with an old auth_time', () => sign(googleClaims({ auth_time: now() - 11 * 60 - 5 }))],
    ['with auth_time in the future', () => sign(googleClaims({ auth_time: now() + 120 }))],
    ['with a non-numeric auth_time', () => sign(googleClaims({ auth_time: 'recent' }))],
    ['that is not a JWT', async () => 'not-a-token'],
    [
      'signed with a symmetric algorithm',
      () =>
        new SignJWT(googleClaims())
          .setProtectedHeader({ alg: 'HS256', kid: 'google-key' })
          .setIssuer(ISSUER)
          .setAudience(PROJECT)
          .setSubject('firebase-uid-1')
          .setExpirationTime('1h')
          .sign(new TextEncoder().encode('a-shared-secret-of-sufficient-length'))
    ],
    [
      'unsigned (alg none)',
      async () => {
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
        return `${encode({ alg: 'none' })}.${encode({ ...googleClaims(), iss: ISSUER, aud: PROJECT, sub: 'firebase-uid-1', exp: now() + 600 })}.`
      },
    ],
  ])('refuses a token %s as READER_TOKEN_INVALID', async (_label, make) => {
    await expect(verifier.verify(await make())).rejects.toMatchObject({
      code: 'READER_TOKEN_INVALID',
    })
  })

  it('accepts auth_time inside the ten-minute window and the clock tolerance', async () => {
    await expect(
      verifier.verify(await sign(googleClaims({ auth_time: now() - 9 * 60 })))
    ).resolves.toMatchObject({ uid: 'firebase-uid-1' })
    await expect(
      verifier.verify(await sign(googleClaims({ auth_time: now() + 30 })))
    ).resolves.toMatchObject({ uid: 'firebase-uid-1' })
  })

  it.each([
    ['email_verified is false', { email_verified: false }],
    ['email_verified is missing', { email_verified: undefined }],
    ['email_verified is the string "true"', { email_verified: 'true' }],
    ['the email is absent', { email: undefined }],
    ['the email is empty', { email: '' }],
    ['the email is blank', { email: '   ' }],
  ])('refuses as READER_EMAIL_UNVERIFIED when %s', async (_label, overrides) => {
    await expect(verifier.verify(await sign(googleClaims(overrides)))).rejects.toMatchObject({
      code: 'READER_EMAIL_UNVERIFIED',
    })
  })

  it('gives an unverified password account the unverified reason, not the provider reason', async () => {
    const token = await sign(
      googleClaims({ email_verified: false, firebase: { sign_in_provider: 'password' } })
    )
    await expect(verifier.verify(token)).rejects.toMatchObject({ code: 'READER_EMAIL_UNVERIFIED' })
  })

  it('accepts a verified emailed-link identity, which has no name, and never makes a name of the email', async () => {
    const identity = await verifier.verify(
      await sign(
        googleClaims({
          name: undefined,
          picture: undefined,
          firebase: { sign_in_provider: 'password', identities: { email: ['ada@example.com'] } },
        })
      )
    )
    expect(identity).toEqual({
      uid: 'firebase-uid-1',
      name: null,
      avatarUrl: null,
      email: 'ada@example.com',
    })
  })

  it.each([['github.com'], ['anonymous'], ['phone'], ['custom'], [undefined]])(
    'refuses a verified identity from provider %s as READER_PROVIDER_NOT_ALLOWED',
    async provider => {
      const token = await sign(googleClaims({ firebase: { sign_in_provider: provider } }))
      await expect(verifier.verify(token)).rejects.toMatchObject({
        code: 'READER_PROVIDER_NOT_ALLOWED',
      })
    }
  )

  it('refuses a token with no firebase claim as READER_PROVIDER_NOT_ALLOWED', async () => {
    await expect(
      verifier.verify(await sign(googleClaims({ firebase: undefined })))
    ).rejects.toMatchObject({ code: 'READER_PROVIDER_NOT_ALLOWED' })
  })

  it('reports an unreachable key endpoint as a platform failure', async () => {
    const unreachable: JWTVerifyGetKey = async () => {
      throw new TypeError('fetch failed')
    }
    const offline = new FirebaseTokenVerifier(configured(PROJECT), unreachable)
    await expect(offline.verify(await sign(googleClaims()))).rejects.toMatchObject({
      code: 'READER_SIGN_IN_UNAVAILABLE',
      status: 503,
    })
  })

  it('answers READER_SIGN_IN_UNAVAILABLE without touching the key set when no project is configured', async () => {
    const neverCalled: JWTVerifyGetKey = async () => {
      throw new Error('the key set must not be used')
    }
    const off = new FirebaseTokenVerifier(configured(undefined), neverCalled)
    await expect(off.verify(await sign(googleClaims()))).rejects.toMatchObject({
      code: 'READER_SIGN_IN_UNAVAILABLE',
    })
  })

  it('allows exactly Google and the value Firebase reports for an emailed link', () => {
    expect([...FIREBASE_ALLOWED_PROVIDERS]).toEqual(['google.com', 'password'])
  })

  describe('display name rule', () => {
    it.each([
      ['Ada', 'Ada'],
      ['  Ada Reader  ', 'Ada Reader'],
      ['Žofie Nováková 🦊', 'Žofie Nováková 🦊'],
      ['<b>Ada</b> & co.', '<b>Ada</b> & co.'],
      ['A\u0000da\u202E\u200B', 'Ada'],
      ['x'.repeat(100), 'x'.repeat(100)],
    ])('accepts %j', (typed, stored) => {
      expect(displayNameFrom(typed)).toBe(stored)
      expect(isDisplayNameTooLong(typed)).toBe(false)
    })

    it.each([[''], ['   '], ['\u200B\u202E'], ['\n\t'], [undefined], [null], [42]])(
      'has no name in %j',
      value => {
        expect(displayNameFrom(value)).toBeNull()
      }
    )

    it('counts the limit after cleaning and by character', () => {
      expect(isDisplayNameTooLong('x'.repeat(101))).toBe(true)
      expect(isDisplayNameTooLong(`  ${'x'.repeat(100)}\u200B\u200B  `)).toBe(false)
      expect(isDisplayNameTooLong('🦊'.repeat(100))).toBe(false)
      expect(isDisplayNameTooLong('🦊'.repeat(101))).toBe(true)
    })
  })
})
