import { Inject, Injectable, Logger } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import {
  AppError,
  ReaderNameRequiredError,
  ReaderSessionInvalidError,
  ReaderSignInRateLimitedError,
  ReaderSignInUnavailableError,
} from '../../common/errors'
import { hashToken } from '../../common/utils/crypto.util'
import { POSTGRES_CLIENT, type PostgresClient } from '../database/postgres.module'
import {
  displayNameFrom,
  FirebaseTokenVerifier,
  type VerifiedFirebaseIdentity,
} from './firebase-token.verifier'
import { ReaderTokenIssuer } from './reader-token.issuer'

/** What any response may carry about a reader. Never an email or a Firebase uid. */
export interface Reader {
  id: string
  displayName: string
  avatarUrl: string | null
  isStaff: boolean
}

export interface ReaderSessionTokens {
  access_token: string
  /** null when the caller lost a rotation race and must keep the cookie it has. */
  refresh_token: string | null
  reader: Reader
}

export const READER_SESSION_DAYS = 30
export const READER_ROTATION_GRACE_SECONDS = 60
export const READER_SIGN_IN_LIMIT = 5
export const READER_SIGN_IN_WINDOW_MS = 60_000

// Above this many tracked identities the limiter drops entries whose window has passed.
const LIMITER_SWEEP_THRESHOLD = 5000

interface ReaderRow extends Record<string, unknown> {
  id: string
  display_name: string
  avatar_url: string | null
  is_staff: boolean
}

interface SessionRow extends ReaderRow {
  session_id: string
  is_current: boolean
  is_live: boolean
  in_grace: boolean
}

// Every read of a reader works out the staff answer again, from the link and the
// linked CMS account as it is now: demoting, unverifying or deleting that account
// takes effect on the next read. Note: only the boolean leaves the query; the
// link, the account's id, role and email are never selected.
const READER_COLUMNS = 'r.id, r.display_name, r.avatar_url, (u.id IS NOT NULL) AS is_staff'
const STAFF_JOIN = `LEFT JOIN users u ON u.id = r.staff_user_id
         AND u.is_verified AND u.role IN ('writer', 'admin')`

// The CMS accounts a reader can be recognised as: a handful of rows. Note: this
// query takes no parameter. The reader's email is compared with its rows in the
// gateway's memory and is never sent to the database.
const STAFF_ACCOUNTS = `SELECT id, email FROM users
       WHERE is_verified AND role IN ('writer', 'admin')
       ORDER BY id`

interface StaffAccountRow extends Record<string, unknown> {
  id: string
  email: string
}

@Injectable()
export class ReadersService {
  private readonly logger = new Logger(ReadersService.name)
  // Note: held per instance, as the global throttle is. Keyed by Firebase uid,
  // which is never logged.
  private readonly attempts = new Map<string, number[]>()

  constructor(
    @Inject(POSTGRES_CLIENT) private readonly db: PostgresClient,
    private readonly verifier: FirebaseTokenVerifier,
    private readonly tokenIssuer: ReaderTokenIssuer
  ) {}

  /**
   * `typedName` is the display name a first-time reader gave when their sign-in
   * carries none (an emailed link). It is used only to create a reader whose
   * token has no name; it never changes an existing reader or a provider's name.
   */
  async exchange(idToken: string, typedName?: string): Promise<ReaderSessionTokens> {
    let readerId: string | undefined
    try {
      const identity = await this.verifier.verify(idToken)
      this.countAttempt(identity.uid)
      const reader = await this.findOrCreateReader(identity, typedName)
      readerId = reader.id
      const accessToken = await this.tokenIssuer.issue(reader)
      const refreshToken = await this.createSession(reader.id)
      this.logSignIn('ok', 'ok', false, readerId)
      return { access_token: accessToken, refresh_token: refreshToken, reader }
    } catch (error) {
      const failure = this.asReaderError(error)
      const platformCaused = failure instanceof ReaderSignInUnavailableError
      this.logSignIn(platformCaused ? 'failed' : 'refused', failure.code, platformCaused, readerId)
      throw failure
    }
  }

  async refresh(refreshToken: string): Promise<ReaderSessionTokens> {
    const presentedHash = hashToken(refreshToken)
    try {
      const session = await this.findSession(presentedHash)
      if (!session?.is_live) throw new ReaderSessionInvalidError()
      const reader = toReader(session)

      if (!session.is_current) {
        // The token was replaced by another request. Shortly after the rotation
        // that is a lost race, not theft: answer with an access token only.
        if (!session.in_grace) throw new ReaderSessionInvalidError()
        return {
          access_token: await this.tokenIssuer.issue(reader),
          refresh_token: null,
          reader,
        }
      }

      const accessToken = await this.tokenIssuer.issue(reader)
      const nextToken = generateRefreshToken()
      // Compare-and-swap: exactly one caller rotates a given token, across instances.
      const rotated = await this.db.query(
        `UPDATE reader_sessions
         SET refresh_token_hash = $1, previous_token_hash = $2, rotated_at = NOW(),
             expires_at = NOW() + make_interval(days => $3)
         WHERE id = $4 AND refresh_token_hash = $2 AND expires_at > NOW()`,
        [hashToken(nextToken), presentedHash, READER_SESSION_DAYS, session.session_id]
      )
      if (rotated.rowCount === 1) {
        return { access_token: accessToken, refresh_token: nextToken, reader }
      }

      const raced = await this.findSession(presentedHash)
      if (!raced?.is_live || raced.is_current || !raced.in_grace) {
        throw new ReaderSessionInvalidError()
      }
      return { access_token: accessToken, refresh_token: null, reader }
    } catch (error) {
      const failure = this.asReaderError(error)
      if (failure instanceof ReaderSignInUnavailableError) {
        this.logger.error('reader_session_refresh outcome=failed platform_caused=true')
      }
      throw failure
    }
  }

  async signOut(refreshToken: string): Promise<{ success: true }> {
    try {
      await this.db.query(
        `DELETE FROM reader_sessions
         WHERE refresh_token_hash = $1
            OR (previous_token_hash = $1 AND rotated_at > NOW() - make_interval(secs => $2))`,
        [hashToken(refreshToken), READER_ROTATION_GRACE_SECONDS]
      )
    } catch (error) {
      // Sign-out always succeeds for the caller; the session then ends at its expiry.
      this.logger.error(`reader_sign_out outcome=failed reason=${errorName(error)}`)
    }
    return { success: true }
  }

  async findReader(readerId: string): Promise<Reader | null> {
    const result = await this.db.query<ReaderRow>(
      `SELECT ${READER_COLUMNS} FROM readers r ${STAFF_JOIN} WHERE r.id = $1`,
      [readerId]
    )
    return result.rows.length > 0 ? toReader(result.rows[0]) : null
  }

  private countAttempt(uid: string): void {
    const now = Date.now()
    const recent = (this.attempts.get(uid) ?? []).filter(at => now - at < READER_SIGN_IN_WINDOW_MS)
    if (recent.length >= READER_SIGN_IN_LIMIT) {
      this.attempts.set(uid, recent)
      const retryAfterMs = recent[0] + READER_SIGN_IN_WINDOW_MS - now
      throw new ReaderSignInRateLimitedError(Math.max(1, Math.ceil(retryAfterMs / 1000)))
    }
    recent.push(now)
    this.attempts.set(uid, recent)

    if (this.attempts.size > LIMITER_SWEEP_THRESHOLD) {
      for (const [key, times] of this.attempts) {
        if (times.every(at => now - at >= READER_SIGN_IN_WINDOW_MS)) this.attempts.delete(key)
      }
    }
  }

  private async findOrCreateReader(
    identity: VerifiedFirebaseIdentity,
    typedName?: string
  ): Promise<Reader> {
    // Worked out before anything is written: if this read fails, the sign-in
    // fails with the reader untouched.
    const staffUserId = await this.findStaffAccountId(identity.email)

    // A returning reader keeps their name; the avatar follows the provider and
    // the staff link is set or cleared again at every sign-in, in the statement
    // that writes the reader.
    const returning = await this.db.query<ReaderRow>(
      `WITH r AS (
         UPDATE readers SET avatar_url = $2, last_sign_in_at = NOW(),
                staff_user_id = $3::uuid
         WHERE firebase_uid = $1
         RETURNING id, display_name, avatar_url, staff_user_id
       )
       SELECT ${READER_COLUMNS} FROM r ${STAFF_JOIN}`,
      [identity.uid, identity.avatarUrl, staffUserId]
    )
    if (returning.rows.length > 0) return toReader(returning.rows[0])

    // The token's name wins. A typed name is cleaned by the same rule and is
    // never derived from anything but what the reader typed.
    const name = identity.name ?? displayNameFrom(typedName)
    if (!name) throw new ReaderNameRequiredError()

    // Two first sign-ins can race; the conflict branch keeps the name that won.
    const created = await this.db.query<ReaderRow>(
      `WITH r AS (
         INSERT INTO readers (firebase_uid, display_name, avatar_url, last_sign_in_at, staff_user_id)
         VALUES ($1, $2, $3, NOW(), $4::uuid)
         ON CONFLICT (firebase_uid)
         DO UPDATE SET avatar_url = EXCLUDED.avatar_url, last_sign_in_at = NOW(),
                       staff_user_id = EXCLUDED.staff_user_id
         RETURNING id, display_name, avatar_url, staff_user_id
       )
       SELECT ${READER_COLUMNS} FROM r ${STAFF_JOIN}`,
      [identity.uid, name, identity.avatarUrl, staffUserId]
    )
    return toReader(created.rows[0])
  }

  /**
   * The id of the verified writer or admin CMS account whose email equals the
   * sign-in email in any letter case, or null. Note: the email is compared here,
   * in memory, and goes no further: not into a query, a log line or a response.
   */
  private async findStaffAccountId(email: string): Promise<string | null> {
    const accounts = await this.db.query<StaffAccountRow>(STAFF_ACCOUNTS)
    const wanted = email.toLowerCase()
    // Rows arrive ordered by id, so two accounts that both match give the lowest id.
    const match = accounts.rows.find(account => account.email.toLowerCase() === wanted)
    return match ? match.id : null
  }

  private async createSession(readerId: string): Promise<string> {
    const refreshToken = generateRefreshToken()
    // Housekeeping for every reader, so sessions of readers who never return go too.
    await this.db.query('DELETE FROM reader_sessions WHERE expires_at <= NOW()')
    await this.db.query(
      `INSERT INTO reader_sessions (reader_id, refresh_token_hash, expires_at)
       VALUES ($1, $2, NOW() + make_interval(days => $3))`,
      [readerId, hashToken(refreshToken), READER_SESSION_DAYS]
    )
    return refreshToken
  }

  private async findSession(tokenHash: string): Promise<SessionRow | undefined> {
    const result = await this.db.query<SessionRow>(
      `SELECT s.id AS session_id,
              s.refresh_token_hash = $1 AS is_current,
              s.expires_at > NOW() AS is_live,
              COALESCE(s.rotated_at > NOW() - make_interval(secs => $2), FALSE) AS in_grace,
              ${READER_COLUMNS}
       FROM reader_sessions s
       JOIN readers r ON r.id = s.reader_id
       ${STAFF_JOIN}
       WHERE s.refresh_token_hash = $1 OR s.previous_token_hash = $1
       ORDER BY (s.refresh_token_hash = $1) DESC
       LIMIT 1`,
      [tokenHash, READER_ROTATION_GRACE_SECONDS]
    )
    return result.rows.length > 0 ? result.rows[0] : undefined
  }

  /** Reader-caused refusals pass through; everything else is a platform failure. */
  private asReaderError(error: unknown): AppError {
    if (error instanceof AppError && error.code.startsWith('READER_')) return error
    this.logger.error(`Reader sign-in dependency failed: ${errorName(error)}`)
    return new ReaderSignInUnavailableError()
  }

  // Note: this line is what the "no platform-caused sign-in error" objective is
  // queried on. It may carry the platform reader id; never an email, a token, a
  // Firebase uid, or anything about a linked CMS account.
  private logSignIn(
    outcome: 'ok' | 'refused' | 'failed',
    reason: string,
    platformCaused: boolean,
    readerId?: string
  ): void {
    const line =
      `reader_sign_in outcome=${outcome} reason=${reason} platform_caused=${platformCaused}` +
      (readerId ? ` reader_id=${readerId}` : '')
    if (platformCaused) this.logger.error(line)
    else if (outcome === 'ok') this.logger.log(line)
    else this.logger.warn(line)
  }
}

function toReader(row: ReaderRow): Reader {
  return {
    id: row.id,
    displayName: row.display_name,
    avatarUrl: row.avatar_url,
    isStaff: row.is_staff === true,
  }
}

function generateRefreshToken(): string {
  return randomBytes(32).toString('hex')
}

// Note: only the error class name is logged; messages can quote query parameters.
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown'
}
