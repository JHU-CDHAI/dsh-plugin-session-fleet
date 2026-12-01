/** Compact plain-text renderers for read-only Fleet tools (non-PTC display and logs). */

interface ListRow {
  sessionId: string
  running: boolean
  updatedAt: string
  title?: string
  cwd?: string
}

interface ListValue {
  sessions: ListRow[]
  total: number
  hasMore: boolean
  nextOffset?: number
}

interface SearchHit {
  sessionId: string
  title?: string
  cwd?: string
  updatedAt: string
  seq: number
  role: string
  snippet: string
}

interface SearchValue {
  hits: SearchHit[]
  totalMatches: number
}

interface MessageRow {
  seq: number
  role: 'user' | 'peer' | 'assistant'
  senderSessionId?: string
  time: string
  text: string
  truncated?: boolean
  fullLength?: number
}

interface PendingItem {
  messageId: string
  senderSessionId: string
  kind: string
  task?: string
  summary: string
}

type InspectValue =
  | {
      sessionId: string
      title?: string
      cwd?: string
      running: boolean
      updatedAt: string
      logPath?: string
      messageCount: number
      firstPrompt?: MessageRow
      recentMessages: MessageRow[]
      pendingInbox?: PendingItem[]
    }
  | {
      sessionId: string
      matches: Array<{ seq: number; role: 'user' | 'peer' | 'assistant'; senderSessionId?: string; time: string; snippet: string }>
      totalMatches: number
    }
  | {
      sessionId: string
      message: MessageRow
      context: MessageRow[]
    }

function compactAge(iso: string): string {
  const ageMs = Math.max(0, Date.now() - new Date(iso).getTime())
  if (ageMs < 60_000) return Math.round(ageMs / 1000) + 's ago'
  if (ageMs < 3_600_000) return Math.round(ageMs / 60_000) + 'm ago'
  if (ageMs < 86_400_000) return Math.round(ageMs / 3_600_000) + 'h ago'
  return Math.round(ageMs / 86_400_000) + 'd ago'
}

function shortPath(path: string): string {
  const parts = path.split('/').filter(Boolean)
  if (parts.length <= 2) return path
  return '…/' + parts.slice(-2).join('/')
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function roleTag(item: { role: string; senderSessionId?: string }): string {
  return item.role === 'peer' && item.senderSessionId !== undefined ? `peer ${item.senderSessionId}` : item.role
}

function truncNote(item: { truncated?: boolean; fullLength?: number }): string {
  return item.truncated ? ` [truncated, ${item.fullLength ?? '?'} chars]` : ''
}

/** Render list_sessions as compact pipe-delimited rows. */
export function renderList(value: ListValue): string {
  if (value.sessions.length === 0) return 'No matching sessions.'
  const header =
    `${value.total} session${value.total === 1 ? '' : 's'}` +
    (value.hasMore && value.nextOffset !== undefined ? ` (showing ${value.sessions.length}, nextOffset: ${value.nextOffset})` : '') +
    ':'
  const rows = value.sessions.map(row =>
    [row.sessionId, row.running ? 'running' : 'idle', compactAge(row.updatedAt), row.title ?? '(untitled)', ...(row.cwd === undefined ? [] : [shortPath(row.cwd)])].join(' | ')
  )
  return [header, ...rows].join('\n')
}

/** Render search_sessions as compact grep-style session blocks. */
export function renderSearch(value: SearchValue): string {
  if (value.hits.length === 0) return 'No matching sessions.'
  const header =
    `${value.totalMatches} matching session${value.totalMatches === 1 ? '' : 's'}` + (value.totalMatches > value.hits.length ? ` (showing ${value.hits.length})` : '') + ':'
  const blocks = value.hits.map(hit => {
    const meta = [hit.sessionId, hit.title ?? '(untitled)', ...(hit.cwd === undefined ? [] : [shortPath(hit.cwd)]), hit.updatedAt.slice(0, 16).replace('T', ' ')].join(' | ')
    return `${meta}\n  #${hit.seq} [${hit.role}] ${oneLine(hit.snippet)}`
  })
  return [header, ...blocks].join('\n')
}

/** Render inspect_session as readable header + conversation text without JSON escaping. */
export function renderInspect(value: InspectValue): string {
  if ('matches' in value) {
    if (value.matches.length === 0) return `session: ${value.sessionId}\nNo matching messages.`
    const header =
      `session: ${value.sessionId} (${value.totalMatches} match${value.totalMatches === 1 ? '' : 'es'}` +
      (value.totalMatches > value.matches.length ? `, showing ${value.matches.length}` : '') +
      ')'
    const lines = value.matches.map(m => `#${m.seq} [${roleTag(m)} ${m.time.slice(0, 16).replace('T', ' ')}] ${oneLine(m.snippet)}`)
    return [header, ...lines].join('\n')
  }

  if ('message' in value) {
    const m = value.message
    const parts = [`session: ${value.sessionId}`, `#${m.seq} [${roleTag(m)} ${m.time}]${truncNote(m)}`, m.text]
    if (value.context.length > 0) {
      parts.push('', '[context]')
      for (const c of value.context) {
        parts.push(`#${c.seq} [${roleTag(c)}]${truncNote(c)}\n${c.text}`)
      }
    }
    return parts.join('\n')
  }

  const lines = [`session: ${value.sessionId} (${value.running ? 'running' : 'idle'}, ${value.messageCount} messages)`]
  if (value.title !== undefined) lines.push(`title: ${value.title}`)
  if (value.cwd !== undefined) lines.push(`cwd: ${value.cwd}`)
  lines.push(`updated: ${value.updatedAt}`)
  if (value.logPath !== undefined) lines.push(`log: ${value.logPath}`)

  if (value.pendingInbox !== undefined && value.pendingInbox.length > 0) {
    lines.push('', '[pending inbox]')
    for (const item of value.pendingInbox) {
      lines.push(`- #${item.messageId} [${item.kind} from ${item.senderSessionId}] ${item.task ? item.task + ': ' : ''}${oneLine(item.summary)}`)
    }
  }

  if (value.firstPrompt !== undefined) {
    const fp = value.firstPrompt
    lines.push('', `[first #${fp.seq} ${roleTag(fp)}]${truncNote(fp)}`, fp.text)
  }

  if (value.recentMessages.length > 0) {
    lines.push('', '[recent]')
    for (const m of value.recentMessages) {
      lines.push(`#${m.seq} [${roleTag(m)}]${truncNote(m)}\n${m.text}`)
    }
  } else {
    lines.push('', '(no conversation messages)')
  }

  return lines.join('\n')
}
