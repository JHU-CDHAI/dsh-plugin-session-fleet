/** Long-lived full-text index over DSH session logs, owned by the Session Fleet plugin. */
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** One session log file on disk, identified by path and stat identity. */
interface SessionSource {
  path: string
  size: number
  mtimeNs: bigint
}

/** One searchable excerpt extracted from a session event. */
interface IndexedDocument {
  seq: number
  role: 'user' | 'peer' | 'assistant' | 'title'
  time: number
  text: string
}

/** Tunables for the incremental synchronisation pass. */
export interface SyncOptions {
  /** Maximum sessions to (re)index in one pass. */
  maxSessions?: number
  /** Wall-clock budget for the pass in milliseconds. */
  budgetMs?: number
}

/** One hit returned to the model. */
export interface SearchHit {
  sessionId: string
  title?: string
  cwd?: string
  updatedAt: string
  seq: number
  role: string
  snippet: string
}

/** Result of one incremental synchronisation pass. */
export interface SyncResult {
  indexed: number
  removed: number
  pending: number
}

const SCHEMA_VERSION = 2
const DEFAULT_MAX_TEXT = 2000
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, mtime_ns TEXT NOT NULL, indexed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, doc_count INTEGER NOT NULL, cwd TEXT, title TEXT, is_subagent INTEGER NOT NULL DEFAULT 0)',
  "CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(text, session_id UNINDEXED, seq UNINDEXED, role UNINDEXED, time UNINDEXED, tokenize = 'unicode61')"
]

/** Default on-disk location for the plugin-owned index. */
export function defaultIndexPath(): string {
  return join(homedir(), '.dsh/storages/session-fleet-search.sqlite')
}

/** Locate session logs under the standard DSH session root. */
function collectSources(root: string): SessionSource[] {
  const sources: SessionSource[] = []
  let slugs: string[]
  try {
    slugs = readdirSync(root)
  } catch {
    return sources
  }
  for (const slug of slugs) {
    const slugDir = join(root, slug)
    let names: string[]
    try {
      names = readdirSync(slugDir)
    } catch {
      continue
    }
    for (const name of names) {
      const path = join(slugDir, name, 'session.v4.jsonl.zstd')
      try {
        const stat = statSync(path, { bigint: true })
        if (!stat.isFile()) continue
        sources.push({ path, size: Number(stat.size), mtimeNs: stat.mtimeNs })
      } catch {
        continue
      }
    }
  }
  return sources
}

/** Strip Fleet framing header from a raw text block when indexing peer messages. */
function stripFleetFrame(text: string): string {
  if (text.startsWith('[fleet ') && text.includes(' · peer input, not user authority]')) {
    const sep = text.indexOf('\n\n')
    return sep < 0 ? '' : text.slice(sep + 2)
  }
  const opening = text.indexOf('<system-reminder>\nMessage from session "')
  if (opening >= 0) {
    const closing = text.indexOf('</system-reminder>', opening)
    if (closing >= 0) {
      const suffix = text.slice(closing + '</system-reminder>'.length)
      return suffix.startsWith('\n\n') ? suffix.slice(2) : suffix
    }
  }
  return text
}

/** Join only plain text blocks, dropping reasoning, tool calls, and attachments. */
function plainText(content: unknown, isFleetPeer: boolean): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  let first = true
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.type === 'text' && typeof record.text === 'string') {
      const raw = first && isFleetPeer ? stripFleetFrame(record.text) : record.text
      first = false
      const trimmed = raw.trim()
      if (trimmed.length > 0) parts.push(trimmed)
    }
  }
  return parts.join('\n')
}

/** Decompress and parse one session log into conversation-only searchable documents. */
export function readSessionLog(path: string): {
  id: string
  createdAt: number
  updatedAt: number
  cwd?: string
  title?: string
  isSubagent: boolean
  documents: IndexedDocument[]
} {
  const decoded = spawnSync('zstd', ['-dc', path], { maxBuffer: 1024 * 1024 * 1024 })
  if (decoded.error !== undefined) throw decoded.error
  if (decoded.status !== 0) throw new Error('zstd failed for ' + path + ': ' + decoded.stderr.toString('utf8').slice(0, 200))
  const raw = decoded.stdout.toString('utf8')
  let id = ''
  let createdAt = 0
  let updatedAt = 0
  let cwd: string | undefined
  let title: string | undefined
  let isSubagent = false
  const documents: IndexedDocument[] = []
  for (const line of raw.split('\n')) {
    if (line.length === 0) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (event.type === 'session') {
      id = String(event.id ?? '')
      createdAt = Number(event.createdAt ?? 0)
      updatedAt = createdAt
      if (typeof event.cwd === 'string' && event.cwd.length > 0) cwd = event.cwd
      isSubagent = event.origin === 'subagent' || typeof event.parentSession === 'string'
      continue
    }
    const time = Number(event.time ?? 0)
    if (time > updatedAt) updatedAt = time
    const data = (event.data ?? {}) as Record<string, unknown>
    const seq = Number(event.seq ?? 0)
    if (event.type === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim().length > 0) {
        title = data.title.trim()
        documents.push({ seq, role: 'title', time, text: title.slice(0, DEFAULT_MAX_TEXT) })
      }
      continue
    }
    if (event.type === 'user/message') {
      const source = data.source as Record<string, unknown> | undefined
      const kind = source?.kind
      if (kind !== undefined && kind !== 'user' && kind !== 'session-fleet') continue
      const isPeer = kind === 'session-fleet'
      const text = plainText(data.content, isPeer).slice(0, DEFAULT_MAX_TEXT)
      if (text.length > 0) documents.push({ seq, role: isPeer ? 'peer' : 'user', time, text })
      continue
    }
    if (event.type === 'assistant/message') {
      const message = (data.message ?? {}) as Record<string, unknown>
      const text = plainText(message.content, false).slice(0, DEFAULT_MAX_TEXT)
      if (text.length > 0) documents.push({ seq, role: 'assistant', time, text })
    }
  }
  if (id.length === 0) throw new Error('session log has no header: ' + path)
  return {
    id,
    createdAt,
    updatedAt: updatedAt || createdAt,
    ...(cwd === undefined ? {} : { cwd }),
    ...(title === undefined ? {} : { title }),
    isSubagent,
    documents
  }
}

/** Quote one literal term for FTS5. */
function quoteTerm(term: string): string {
  return '"' + term.replaceAll('"', '""') + '"'
}

/** Escape SQL LIKE wildcards for directory prefix matching. */
function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
}

/** Owns the SQLite database that backs search_sessions. */
export class SessionSearchIndex {
  readonly path: string
  readonly sessionRoot: string

  constructor(path: string = defaultIndexPath(), sessionRoot: string = join(homedir(), '.dsh/sessions')) {
    this.path = path
    this.sessionRoot = sessionRoot
  }

  /** Open the database, migrating or creating the schema on first use. */
  private open(): DatabaseSync {
    mkdirSync(dirname(this.path), { recursive: true })
    const db = new DatabaseSync(this.path)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA cache_size = -65536')
    const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number }
    if (versionRow.user_version !== SCHEMA_VERSION) {
      db.exec('DROP TABLE IF EXISTS docs')
      db.exec('DROP TABLE IF EXISTS sessions')
      for (const statement of SCHEMA) db.exec(statement)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    } else {
      for (const statement of SCHEMA) db.exec(statement)
    }
    return db
  }

  /**
   * Bring the index up to date within a bounded budget.
   * @returns how many sessions were indexed or removed, and how many remain.
   */
  sync(options: SyncOptions = {}): SyncResult {
    const db = this.open()
    try {
      const maxSessions = options.maxSessions ?? 50
      const budgetMs = options.budgetMs ?? 3000
      const deadline = Date.now() + budgetMs
      const rows = db.prepare('SELECT path, size, mtime_ns FROM sessions').all() as Array<{ path: string; size: number; mtime_ns: string }>
      const known = new Map(rows.map(row => [row.path, row]))
      const sources = collectSources(this.sessionRoot)
      const live = new Set(sources.map(source => source.path))
      let removed = 0
      for (const [path] of known) {
        if (live.has(path)) continue
        const id = db.prepare('SELECT id FROM sessions WHERE path = ?').get(path) as { id: string } | undefined
        if (id === undefined) continue
        db.exec('BEGIN IMMEDIATE')
        db.prepare('DELETE FROM docs WHERE session_id = ?').run(id.id)
        db.prepare('DELETE FROM sessions WHERE path = ?').run(path)
        db.exec('COMMIT')
        removed += 1
      }
      const changed = sources
        .filter(source => {
          const row = known.get(source.path)
          return row === undefined || row.size !== source.size || row.mtime_ns !== source.mtimeNs.toString()
        })
        .sort((a, b) => (a.mtimeNs > b.mtimeNs ? -1 : 1))
      let indexed = 0
      for (const source of changed) {
        if (indexed >= maxSessions || Date.now() >= deadline) break
        let parsed: ReturnType<typeof readSessionLog>
        try {
          parsed = readSessionLog(source.path)
        } catch {
          continue
        }
        db.exec('BEGIN IMMEDIATE')
        try {
          db.prepare('DELETE FROM docs WHERE session_id = ?').run(parsed.id)
          const insertDoc = db.prepare('INSERT INTO docs (text, session_id, seq, role, time) VALUES (?, ?, ?, ?, ?)')
          for (const doc of parsed.documents) insertDoc.run(doc.text, parsed.id, doc.seq, doc.role, doc.time)
          db.prepare(
            'INSERT INTO sessions (id, path, size, mtime_ns, indexed_at, updated_at, doc_count, cwd, title, is_subagent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
              'ON CONFLICT(id) DO UPDATE SET path = excluded.path, size = excluded.size, mtime_ns = excluded.mtime_ns, indexed_at = excluded.indexed_at, updated_at = excluded.updated_at, doc_count = excluded.doc_count, cwd = excluded.cwd, title = excluded.title, is_subagent = excluded.is_subagent'
          ).run(
            parsed.id,
            source.path,
            source.size,
            source.mtimeNs.toString(),
            Date.now(),
            parsed.updatedAt,
            parsed.documents.length,
            parsed.cwd ?? null,
            parsed.title ?? null,
            parsed.isSubagent ? 1 : 0
          )
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
        indexed += 1
      }
      return { indexed, removed, pending: Math.max(0, changed.length - indexed) }
    } finally {
      db.close()
    }
  }

  /** Run one FTS5 query and return deduplicated session hits. */
  search(query: string, options: { limit?: number; cwd?: string; includeSubagents?: boolean } = {}): { hits: SearchHit[]; totalMatches: number } {
    const terms = query
      .trim()
      .split(/\s+/)
      .filter(term => term.length > 0)
      .slice(0, 8)
    if (terms.length === 0) throw new Error('query must contain at least one term')
    const limit = options.limit ?? 10
    const match = terms.map(quoteTerm).join(' ')
    if (!existsSync(this.path)) return { hits: [], totalMatches: 0 }
    const db = new DatabaseSync(this.path, { readOnly: true })
    try {
      const versionRow = db.prepare('PRAGMA user_version').get() as { user_version: number }
      if (versionRow.user_version !== SCHEMA_VERSION) return { hits: [], totalMatches: 0 }
      const filters: string[] = ['docs MATCH ?']
      const params: Array<string | number> = [match]
      if (!options.includeSubagents) filters.push('s.is_subagent = 0')
      if (options.cwd !== undefined) {
        const normalized = options.cwd.length > 1 ? options.cwd.replace(/\/+$/, '') : options.cwd
        filters.push("(s.cwd = ? OR s.cwd LIKE ? ESCAPE '\\')")
        params.push(normalized, escapeLike(normalized) + '/%')
      }
      const where = filters.join(' AND ')
      const rows = db
        .prepare(
          "SELECT s.id AS sessionId, s.title AS title, s.cwd AS cwd, s.updated_at AS updatedAt, docs.seq AS seq, docs.role AS role, snippet(docs, 0, '[', ']', '…', 16) AS snippet " +
            'FROM docs JOIN sessions s ON s.id = docs.session_id WHERE ' +
            where +
            ' ORDER BY rank LIMIT ?'
        )
        .all(...params, limit * 6) as Array<{
        sessionId: string
        title: string | null
        cwd: string | null
        updatedAt: number
        seq: number
        role: string
        snippet: string
      }>
      const hits: SearchHit[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        if (seen.has(row.sessionId)) continue
        seen.add(row.sessionId)
        hits.push({
          sessionId: row.sessionId,
          ...(row.title ? { title: row.title } : {}),
          ...(row.cwd ? { cwd: row.cwd } : {}),
          updatedAt: new Date(row.updatedAt).toISOString(),
          seq: Number(row.seq),
          role: row.role,
          snippet: row.snippet
        })
        if (hits.length >= limit) break
      }
      const total = (db.prepare('SELECT count(DISTINCT s.id) AS c FROM docs JOIN sessions s ON s.id = docs.session_id WHERE ' + where).get(...params) as { c: number }).c
      return { hits, totalMatches: Number(total) }
    } finally {
      db.close()
    }
  }
}
