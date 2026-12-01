/** Compact plain-text renderers for read-only Fleet tools. */
import { describe, expect, it } from 'vitest'
import { renderInspect, renderList, renderSearch } from '../src/render.ts'

describe('renderList', () => {
  it('renders empty and paginated pipe-delimited rows', () => {
    expect(renderList({ sessions: [], total: 0, hasMore: false })).toBe('No matching sessions.')
    const out = renderList({
      sessions: [
        { sessionId: 's-1', running: true, updatedAt: new Date(Date.now() - 120_000).toISOString(), title: 'Auth refactor', cwd: '/Users/dev/workspace/repo' },
        { sessionId: 's-2', running: false, updatedAt: new Date(Date.now() - 7_200_000).toISOString() }
      ],
      total: 5,
      hasMore: true,
      nextOffset: 2
    })
    expect(out).toContain('5 sessions (showing 2, nextOffset: 2):')
    expect(out).toContain('s-1 | running | 2m ago | Auth refactor | …/workspace/repo')
    expect(out).toContain('s-2 | idle | 2h ago | (untitled)')
  })
})

describe('renderSearch', () => {
  it('renders grep-style session hit blocks', () => {
    expect(renderSearch({ hits: [], totalMatches: 0 })).toBe('No matching sessions.')
    const out = renderSearch({
      hits: [
        {
          sessionId: 's-1',
          title: 'Auth refactor',
          cwd: '/Users/dev/workspace/repo',
          updatedAt: '2026-11-30T06:29:26.000Z',
          seq: 12,
          role: 'user',
          snippet: 'let us update [auth]\nmiddleware'
        }
      ],
      totalMatches: 3
    })
    expect(out).toBe('3 matching sessions (showing 1):\ns-1 | Auth refactor | …/workspace/repo | 2026-11-30 06:29\n  #12 [user] let us update [auth] middleware')
  })
})

describe('renderInspect', () => {
  it('renders overview, search, and read views without JSON escaping', () => {
    const overview = renderInspect({
      sessionId: 's-1',
      title: 'Auth refactor',
      cwd: '/repo',
      running: false,
      updatedAt: '2026-11-30T06:29:26.000Z',
      logPath: '/tmp/s-1.zstd',
      messageCount: 10,
      firstPrompt: { seq: 2, role: 'user', time: '2026-11-30T06:00:00.000Z', text: 'Line 1\nLine 2' },
      recentMessages: [
        { seq: 8, role: 'peer', senderSessionId: 's-lead', time: '2026-11-30T06:20:00.000Z', text: 'Split scope?' },
        { seq: 9, role: 'assistant', time: '2026-11-30T06:29:26.000Z', text: 'Done.', truncated: true, fullLength: 2000 }
      ],
      pendingInbox: [{ messageId: 'm-1', senderSessionId: 's-lead', kind: 'propose', task: 'Split', summary: 'I own src/' }]
    })
    expect(overview).toContain('session: s-1 (idle, 10 messages)')
    expect(overview).toContain('log: /tmp/s-1.zstd')
    expect(overview).toContain('[pending inbox]\n- #m-1 [propose from s-lead] Split: I own src/')
    expect(overview).toContain('[first #2 user]\nLine 1\nLine 2')
    expect(overview).toContain('#8 [peer s-lead]\nSplit scope?')
    expect(overview).toContain('#9 [assistant] [truncated, 2000 chars]\nDone.')

    const search = renderInspect({
      sessionId: 's-1',
      matches: [{ seq: 2, role: 'user', time: '2026-11-30T06:00:00.000Z', snippet: 'auth\nflow' }],
      totalMatches: 1
    })
    expect(search).toBe('session: s-1 (1 match)\n#2 [user 2026-11-30 06:00] auth flow')

    const read = renderInspect({
      sessionId: 's-1',
      message: { seq: 8, role: 'peer', senderSessionId: 's-lead', time: '2026-11-30T06:20:00.000Z', text: 'Full body\nline 2' },
      context: [{ seq: 9, role: 'assistant', time: '2026-11-30T06:29:26.000Z', text: 'Next reply' }]
    })
    expect(read).toContain('#8 [peer s-lead 2026-11-30T06:20:00.000Z]\nFull body\nline 2')
    expect(read).toContain('[context]\n#9 [assistant]\nNext reply')
  })
})
