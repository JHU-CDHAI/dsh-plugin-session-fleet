import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { SessionSearchIndex } from '../src/search-index.ts'
import { afterEach, describe, expect, it } from 'vitest'

const roots: string[] = []
function fixture(): { root: string; indexPath: string } {
  const base = mkdtempSync(join(tmpdir(), 'fleet-index-'))
  roots.push(base)
  const root = join(base, 'sessions')
  mkdirSync(join(root, 'slug', 's1'), { recursive: true })
  mkdirSync(join(root, 'slug', 's2'), { recursive: true })
  mkdirSync(join(root, 'slug', 'sub1'), { recursive: true })
  return { root, indexPath: join(base, 'index.sqlite') }
}

function writeLog(root: string, id: string, events: string[], headerExtra: Record<string, unknown> = {}): void {
  const lines = [JSON.stringify({ type: 'session', version: 4, id, createdAt: 1700000000000, cwd: '/repo/a', ...headerExtra }), ...events].join('\n') + '\n'
  writeFileSync(join(root, 'slug', id, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines)))
}

function userMsg(seq: number, text: string, time = 1700000001000): string {
  return JSON.stringify({ type: 'user/message', seq, time, data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
}

function assistantMsg(seq: number, text: string, time = 1700000002000): string {
  return JSON.stringify({
    type: 'assistant/message',
    seq,
    time,
    data: {
      message: {
        content: [
          { type: 'text', text },
          { type: 'tool-call', name: 'bash', arguments: '{"command":"secret_tool_token"}' }
        ]
      }
    }
  })
}

function toolResult(seq: number, text: string, time = 1700000003000): string {
  return JSON.stringify({ type: 'tool/result', seq, time, data: { message: { content: [{ type: 'text', text }] } } })
}

function titleEv(seq: number, title: string, time = 1700000004000): string {
  return JSON.stringify({ type: 'session/title', seq, time, data: { title } })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('SessionSearchIndex', () => {
  it('indexes conversation text and titles while omitting tool calls and results', () => {
    const { root, indexPath } = fixture()
    writeLog(root, 's1', [titleEv(1, 'Auth rollout plan'), userMsg(2, 'needle alpha'), assistantMsg(3, 'reply beta'), toolResult(4, 'raw_tool_output_noise')])
    writeLog(root, 's2', [userMsg(1, 'unrelated gamma')], { cwd: '/repo/b' })
    const index = new SessionSearchIndex(indexPath, root)
    expect(index.sync({ maxSessions: 10, budgetMs: 1000 })).toMatchObject({ indexed: 2, removed: 0, pending: 0 })

    const res = index.search('needle')
    expect(res.totalMatches).toBe(1)
    expect(res.hits[0]).toMatchObject({
      sessionId: 's1',
      title: 'Auth rollout plan',
      cwd: '/repo/a',
      seq: 2,
      role: 'user',
      updatedAt: new Date(1700000004000).toISOString()
    })

    // Title is searchable
    expect(index.search('rollout').hits.map(h => h.sessionId)).toEqual(['s1'])
    // Tool calls and tool results are NOT indexed
    expect(index.search('secret_tool_token').hits).toEqual([])
    expect(index.search('raw_tool_output_noise').hits).toEqual([])

    // cwd filter works on directory boundary
    expect(index.search('gamma', { cwd: '/repo/a' }).hits).toEqual([])
    expect(index.search('gamma', { cwd: '/repo/b' }).hits.map(h => h.sessionId)).toEqual(['s2'])

    // Incremental sync picks up appended events
    expect(index.sync({ maxSessions: 10, budgetMs: 1000 }).indexed).toBe(0)
    writeLog(root, 's1', [userMsg(2, 'needle alpha'), userMsg(5, 'needle delta', 1700000005000)])
    expect(index.sync({ maxSessions: 10, budgetMs: 1000 }).indexed).toBe(1)
    expect(index.search('delta').hits.map(hit => hit.sessionId)).toEqual(['s1'])
  })

  it('hides subagent sessions by default and exposes them when includeSubagents is true', () => {
    const { root, indexPath } = fixture()
    writeLog(root, 's1', [userMsg(1, 'shared keyword')])
    writeLog(root, 'sub1', [userMsg(1, 'shared keyword subonly')], { origin: 'subagent', parentSession: 's1' })
    const index = new SessionSearchIndex(indexPath, root)
    index.sync({ maxSessions: 10, budgetMs: 1000 })

    expect(index.search('shared').hits.map(h => h.sessionId)).toEqual(['s1'])
    expect(index.search('subonly').hits).toEqual([])
    expect(index.search('subonly', { includeSubagents: true }).hits.map(h => h.sessionId)).toEqual(['sub1'])
  })

  it('drops documents for removed session logs and migrates v1 schema automatically', () => {
    const { root, indexPath } = fixture()
    // Seed a v1-like database with user_version = 0
    const db = new DatabaseSync(indexPath)
    db.exec(
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, mtime_ns TEXT NOT NULL, indexed_at INTEGER NOT NULL, doc_count INTEGER NOT NULL)'
    )
    db.close()

    writeLog(root, 's1', [userMsg(1, 'removable word')])
    const index = new SessionSearchIndex(indexPath, root)
    expect(index.sync({ maxSessions: 10, budgetMs: 1000 }).indexed).toBe(1)
    expect(index.search('removable').hits.map(h => h.sessionId)).toEqual(['s1'])

    rmSync(join(root, 'slug', 's1'), { recursive: true, force: true })
    expect(index.sync({ maxSessions: 10, budgetMs: 1000 })).toMatchObject({ indexed: 0, removed: 1 })
    expect(index.search('removable').hits).toEqual([])
  })
})
