import { Inject, Injectable } from '@nestjs/common'
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose'
import { AppConfigService } from '../../common/config'
import {
  ReaderEmailUnverifiedError,
  ReaderProviderNotAllowedError,
  ReaderSignInUnavailableError,
  ReaderTokenInvalidError,
} from '../../common/errors'

/** Injection token for the key set that verifies Firebase ID tokens. */
export const FIREBASE_KEY_SET = 'FIREBASE_KEY_SET'

// The jwks_uri published at https://securetoken.google.com/<project>/.well-known/openid-configuration
export const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'

// Note: `password` is the value Firebase is expected to report for a sign-in by
// emailed link; it is confirmed from a real token in the local run of the
// emailed-link story. A password account reports the same value, so the
// verified-email check above the provider check stays the control: an account
// whose email was never proven is refused before this list is read.
export const FIREBASE_ALLOWED_PROVIDERS: readonly string[] = ['google.com', 'password']
export const FIREBASE_AUTH_MAX_AGE_SECONDS = 10 * 60
export const FIREBASE_CLOCK_TOLERANCE_SECONDS = 60

const FIREBASE_UID_MAX_LENGTH = 128
/** The guest name limit: 1 to 100 characters once cleaned. */
export const DISPLAY_NAME_MAX_LENGTH = 100
/** How long a typed name may be before cleaning; invisible characters are removed first. */
export const DISPLAY_NAME_MAX_RAW_LENGTH = 400
const AVATAR_URL_MAX_LENGTH = 2048

/** What the rest of the module may know about a verified Firebase identity. */
export interface VerifiedFirebaseIdentity {
  uid: string
  name: string | null
  avatarUrl: string | null
  /**
   * The proven email, for the staff comparison at the exchange and nothing else.
   * Note: it is compared in memory with the CMS accounts and then dropped. It
   * must never be stored, logged, returned or placed in a token.
   */
  email: string
}

export function createFirebaseKeySet(): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(FIREBASE_JWKS_URL), { timeoutDuration: 5000 })
}

// Failures caused by the presented token. Anything else raised while verifying
// (key endpoint unreachable, timed out or returning nonsense) is a platform failure.
export function isTokenFault(error: unknown): boolean {
  return TOKEN_FAULTS.some(fault => error instanceof fault)
}

const TOKEN_FAULTS = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
]

@Injectable()
export class FirebaseTokenVerifier {
  constructor(
    private readonly appConfig: AppConfigService,
    @Inject(FIREBASE_KEY_SET) private readonly keySet: JWTVerifyGetKey
  ) {}

  async verify(idToken: string): Promise<VerifiedFirebaseIdentity> {
    const projectId = this.appConfig.firebaseProjectId
    if (!projectId) {
      throw new ReaderSignInUnavailableError()
    }

    let payload: JWTPayload
    try {
      const verified = await jwtVerify(idToken, this.keySet, {
        algorithms: ['RS256'],
        issuer: `https://securetoken.google.com/${projectId}`,
        audience: projectId,
        requiredClaims: ['exp', 'iat', 'sub', 'auth_time'],
      })
      ;({ payload } = verified)
    } catch (error) {
      if (isTokenFault(error)) {
        throw new ReaderTokenInvalidError()
      }
      throw new ReaderSignInUnavailableError()
    }

    // A Firebase ID token names this project alone, never a list of audiences.
    if (payload.aud !== projectId) {
      throw new ReaderTokenInvalidError()
    }

    const { sub } = payload
    if (typeof sub !== 'string' || sub.length === 0 || sub.length > FIREBASE_UID_MAX_LENGTH) {
      throw new ReaderTokenInvalidError()
    }

    const authTime = payload.auth_time
    const now = Math.floor(Date.now() / 1000)
    if (
      typeof authTime !== 'number' ||
      !Number.isFinite(authTime) ||
      authTime > now + FIREBASE_CLOCK_TOLERANCE_SECONDS ||
      authTime < now - FIREBASE_AUTH_MAX_AGE_SECONDS - FIREBASE_CLOCK_TOLERANCE_SECONDS
    ) {
      throw new ReaderTokenInvalidError()
    }

    // Note: this check runs before the provider check, so an unverified password
    // account created through Firebase's public API gets the unverified reason.
    const email = typeof payload.email === 'string' ? payload.email.trim() : ''
    if (email.length === 0 || payload.email_verified !== true) {
      throw new ReaderEmailUnverifiedError()
    }

    const firebase = payload.firebase as { sign_in_provider?: unknown } | undefined
    const provider = firebase?.sign_in_provider
    if (typeof provider !== 'string' || !FIREBASE_ALLOWED_PROVIDERS.includes(provider)) {
      throw new ReaderProviderNotAllowedError()
    }

    return {
      uid: sub,
      name: displayNameFrom(payload.name),
      avatarUrl: avatarUrlFrom(payload.picture),
      email,
    }
  }
}

// Control, zero-width and direction-override characters: never part of a name or
// an address we store, and a NUL would be refused by the database.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu
const UNSAFE_IN_URL = /[\p{Cc}\p{Cf}\s]/u

/**
 * The one rule for a reader's display name, whether it comes from the token or
 * was typed by the reader: unprintable characters removed, trimmed, at most 100
 * characters. Returns null when nothing is left.
 */
export function displayNameFrom(value: unknown): string | null {
  if (typeof value !== 'string') return null
  // Cut by code point, so a character is never split at the limit.
  const name = Array.from(value.replace(UNPRINTABLE, '').trim())
    .slice(0, DISPLAY_NAME_MAX_LENGTH)
    .join('')
    .trim()
  return name.length > 0 ? name : null
}

/** True when a typed name is still over the limit once cleaned. It is refused, never cut. */
export function isDisplayNameTooLong(value: string): boolean {
  return Array.from(value.replace(UNPRINTABLE, '').trim()).length > DISPLAY_NAME_MAX_LENGTH
}

function avatarUrlFrom(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > AVATAR_URL_MAX_LENGTH) return null
  if (UNSAFE_IN_URL.test(value)) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}
