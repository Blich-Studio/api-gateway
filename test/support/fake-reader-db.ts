import { randomUUID } from 'node:crypto'

interface ReaderRecord {
  id: string
  firebase_uid: string
  display_name: string
  avatar_url: string | null
  staff_user_id: string | null
  sign_ins: number
}

/** The columns of a CMS account that the staff comparison reads. */
export interface UserRecord {
  id: string
  email: string
  is_verified: boolean
  role: 'reader' | 'writer' | 'admin'
  /** Shown as the author of the account's own comments; never the email. */
  display_name?: string
  avatar_url?: string | null
}

interface SessionRecord {
  id: string
  reader_id: string
  refresh_token_hash: string
  previous_token_hash: string | null
  rotated_at: number | null
  expires_at: number
}

interface QueryResult {
  rows: Array<Record<string, unknown>>
  rowCount: number
}

const DAY_MS = 86_400_000

/**
 * In-memory stand-in for the reader queries, for unit and HTTP specs.
 * It models the rules the SQL states (unique uid, compare-and-swap rotation,
 * expiry, grace window, the staff link set at sign-in and the staff answer
 * worked out at each read). It does not run the SQL: the statements will be
 * exercised against PostgreSQL in the local run, which has not happened yet,
 * and until then only the specs' assertions on the SQL text cover them.
 * `clock` is the database's NOW().
 */
export class FakeReaderDb {
  readers: ReaderRecord[] = []
  /** CMS accounts, for the staff comparison. Change a role in place; delete with `deleteUser`. */
  users: UserRecord[] = []
  sessions: SessionRecord[] = []
  statements: Array<{ sql: string; params: unknown[] }> = []
  clock = Date.now()
  failNext: Error | null = null
  beforeQuery: ((sql: string) => Promise<void> | void) | null = null
  /** Answers queries that are not reader queries, for example a CMS account lookup. */
  fallback: ((sql: string, params: unknown[]) => Array<Record<string, unknown>>) | null = null

  advance(ms: number): void {
    this.clock += ms
  }

  end = (): Promise<void> => Promise.resolve()

  /** Deletes a CMS account as PostgreSQL would: `staff_user_id` is ON DELETE SET NULL. */
  deleteUser(id: string): void {
    this.users = this.users.filter(user => user.id !== id)
    for (const reader of this.readers) {
      if (reader.staff_user_id === id) reader.staff_user_id = null
    }
  }

  // The join every reader read goes through: the link, and the account as it is now.
  private publicColumns(reader: ReaderRecord): Record<string, unknown> {
    const linked = this.users.find(user => user.id === reader.staff_user_id)
    return {
      id: reader.id,
      display_name: reader.display_name,
      avatar_url: reader.avatar_url,
      is_staff: linked !== undefined && isStaffAccount(linked),
    }
  }

  query = async (sql: string, params: unknown[] = []): Promise<QueryResult> => {
    this.statements.push({ sql, params })
    if (this.beforeQuery) await this.beforeQuery(sql)
    if (this.failNext) {
      const error = this.failNext
      this.failNext = null
      throw error
    }

    // The staff accounts the gateway compares the sign-in email with, in its own memory.
    if (sql.includes('SELECT id, email FROM users') && sql.includes('is_verified')) {
      return result(
        this.users
          .filter(isStaffAccount)
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(user => ({ id: user.id, email: user.email }))
      )
    }

    if (sql.includes('UPDATE readers SET avatar_url')) {
      const reader = this.readers.find(entry => entry.firebase_uid === params[0])
      if (!reader) return result([])
      reader.avatar_url = params[1] as string | null
      reader.staff_user_id = params[2] as string | null
      reader.sign_ins += 1
      return result([this.publicColumns(reader)])
    }

    if (sql.includes('INSERT INTO readers')) {
      let reader = this.readers.find(entry => entry.firebase_uid === params[0])
      if (reader) {
        reader.avatar_url = params[2] as string | null
        reader.staff_user_id = params[3] as string | null
      } else {
        reader = {
          id: randomUUID(),
          firebase_uid: params[0] as string,
          display_name: params[1] as string,
          avatar_url: params[2] as string | null,
          staff_user_id: params[3] as string | null,
          sign_ins: 1,
        }
        this.readers.push(reader)
      }
      return result([this.publicColumns(reader)])
    }

    if (sql.includes('WHERE r.id = $1')) {
      const reader = this.readers.find(entry => entry.id === params[0])
      return result(reader ? [this.publicColumns(reader)] : [])
    }

    if (sql.includes('DELETE FROM reader_sessions WHERE expires_at')) {
      const before = this.sessions.length
      this.sessions = this.sessions.filter(session => session.expires_at > this.clock)
      return { rows: [], rowCount: before - this.sessions.length }
    }

    if (sql.includes('INSERT INTO reader_sessions')) {
      this.sessions.push({
        id: randomUUID(),
        reader_id: params[0] as string,
        refresh_token_hash: params[1] as string,
        previous_token_hash: null,
        rotated_at: null,
        expires_at: this.clock + (params[2] as number) * DAY_MS,
      })
      return { rows: [], rowCount: 1 }
    }

    if (sql.includes('SELECT s.id AS session_id')) {
      const [hash, graceSeconds] = params as [string, number]
      const session =
        this.sessions.find(entry => entry.refresh_token_hash === hash) ??
        this.sessions.find(entry => entry.previous_token_hash === hash)
      const reader = session && this.readers.find(entry => entry.id === session.reader_id)
      if (!session || !reader) return result([])
      return result([
        {
          session_id: session.id,
          is_current: session.refresh_token_hash === hash,
          is_live: session.expires_at > this.clock,
          in_grace:
            session.rotated_at !== null && session.rotated_at > this.clock - graceSeconds * 1000,
          ...this.publicColumns(reader),
        },
      ])
    }

    if (sql.includes('UPDATE reader_sessions')) {
      const [nextHash, presentedHash, days, id] = params as [string, string, number, string]
      const session = this.sessions.find(
        entry =>
          entry.id === id &&
          entry.refresh_token_hash === presentedHash &&
          entry.expires_at > this.clock
      )
      if (!session) return { rows: [], rowCount: 0 }
      session.refresh_token_hash = nextHash
      session.previous_token_hash = presentedHash
      session.rotated_at = this.clock
      session.expires_at = this.clock + days * DAY_MS
      return { rows: [], rowCount: 1 }
    }

    if (sql.includes('DELETE FROM reader_sessions') && sql.includes('refresh_token_hash = $1')) {
      const [hash, graceSeconds] = params as [string, number]
      const before = this.sessions.length
      this.sessions = this.sessions.filter(
        session =>
          session.refresh_token_hash !== hash &&
          !(
            session.previous_token_hash === hash &&
            session.rotated_at !== null &&
            session.rotated_at > this.clock - graceSeconds * 1000
          )
      )
      return { rows: [], rowCount: before - this.sessions.length }
    }

    return result(this.fallback ? this.fallback(sql, params) : [])
  }
}

function isStaffAccount(user: UserRecord): boolean {
  return user.is_verified && (user.role === 'writer' || user.role === 'admin')
}

function result(rows: Array<Record<string, unknown>>): QueryResult {
  return { rows, rowCount: rows.length }
}
