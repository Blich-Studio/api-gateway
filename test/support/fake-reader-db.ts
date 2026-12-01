import { randomUUID } from 'node:crypto'

interface ReaderRecord {
  id: string
  firebase_uid: string
  display_name: string
  avatar_url: string | null
  sign_ins: number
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
 * expiry, grace window); the SQL itself is exercised against PostgreSQL in the
 * local run. `clock` is the database's NOW().
 */
export class FakeReaderDb {
  readers: ReaderRecord[] = []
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

  query = async (sql: string, params: unknown[] = []): Promise<QueryResult> => {
    this.statements.push({ sql, params })
    if (this.beforeQuery) await this.beforeQuery(sql)
    if (this.failNext) {
      const error = this.failNext
      this.failNext = null
      throw error
    }

    if (sql.includes('UPDATE readers SET avatar_url')) {
      const reader = this.readers.find(entry => entry.firebase_uid === params[0])
      if (!reader) return result([])
      reader.avatar_url = params[1] as string | null
      reader.sign_ins += 1
      return result([publicColumns(reader)])
    }

    if (sql.includes('INSERT INTO readers')) {
      let reader = this.readers.find(entry => entry.firebase_uid === params[0])
      if (reader) {
        reader.avatar_url = params[2] as string | null
      } else {
        reader = {
          id: randomUUID(),
          firebase_uid: params[0] as string,
          display_name: params[1] as string,
          avatar_url: params[2] as string | null,
          sign_ins: 1,
        }
        this.readers.push(reader)
      }
      return result([publicColumns(reader)])
    }

    if (sql.includes('FROM readers WHERE id = $1')) {
      const reader = this.readers.find(entry => entry.id === params[0])
      return result(reader ? [publicColumns(reader)] : [])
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
          ...publicColumns(reader),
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

function publicColumns(reader: ReaderRecord): Record<string, unknown> {
  return { id: reader.id, display_name: reader.display_name, avatar_url: reader.avatar_url }
}

function result(rows: Array<Record<string, unknown>>): QueryResult {
  return { rows, rowCount: rows.length }
}
