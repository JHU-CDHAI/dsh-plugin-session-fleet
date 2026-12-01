/** Conversation-only session inspection over the Host's authorized event log. */
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { peerMessageBody, peerMessageSummary } from './coordination.ts'
import { literalQuery } from './discovery.ts'
import { textPreview } from './text.ts'

const MESSAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    seq: { type: 'integer', required: true },
    role: { type: 'string', required: true, enum: ['user', 'peer', 'assistant'] },
    senderSessionId: { type: 'string' },
    time: { type: 'string', required: true },
    text: { type: 'string', required: true },
    truncated: { type: 'boolean' },
    fullLength: { type: 'integer' }
  }
} as const

const PENDING_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    messageId: { type: 'string', required: true },
    senderSessionId: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    task: { type: 'string' },
    summary: { type: 'string', required: true }
  }
} as const

const OVERVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    title: { type: 'string' },
    cwd: { type: 'string' },
    running: { type: 'boolean', required: true },
    updatedAt: { type: 'string', required: true },
    logPath: { type: 'string', description: 'Raw session log path on disk when available, for deep debugging.' },
    messageCount: { type: 'integer', required: true },
    firstPrompt: MESSAGE_SCHEMA,
    recentMessages: { type: 'array', required: true, items: MESSAGE_SCHEMA },
    pendingInbox: { type: 'array', items: PENDING_ITEM_SCHEMA }
  }
} as const

const SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    matches: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'integer', required: true },
          role: { type: 'string', required: true, enum: ['user', 'peer', 'assistant'] },
          senderSessionId: { type: 'string' },
          time: { type: 'string', required: true },
          snippet: { type: 'string', required: true }
        }
      }
    },
    totalMatches: { type: 'integer', required: true }
  }
} as const

const READ_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    message: { ...MESSAGE_SCHEMA, required: true },
    context: { type: 'array', required: true, items: MESSAGE_SCHEMA }
  }
} as const

/** Discriminated conversation-only output for overview, message search, and single-message read. */
export const INSPECT_OUTPUT_SCHEMA = { oneOf: [OVERVIEW_SCHEMA, SEARCH_SCHEMA, READ_SCHEMA] } as const

/** Flat arguments for inspecting a session's conversation. */
export interface InspectArgs {
  session_id: string
  limit?: number
  query?: string
  seq?: number
  before?: number
  after?: number
}

interface InspectionConfig {
  includeSubagents: boolean
  maxListRows: number
}

interface RawMessage {
  seq: number
  role: 'user' | 'peer' | 'assistant'
  senderSessionId?: string
  time: string
  content: readonly ContentBlock[]
  fullText: string
}

const CONTEXT_MAX = 10
const FIRST_PROMPT_CLIP = 500
const MESSAGE_CLIP = 600
const LAST_REPLY_CLIP = 1200
const READ_TEXT_CLIP = 8000
const PENDING_CLIP = 400
const SNIPPET_CLIP = 240

/** Model-facing parameter schema for inspect_session. */
export function inspectParameters(maxRows: number) {
  return {
    session_id: { type: 'string', required: true, description: 'Session id from list_sessions or search_sessions.' },
    limit: {
      type: 'integer',
      description: `Maximum recent messages or search matches, 1 through ${maxRows}. Defaults to 6 for overview and 10 for query search.`
    },
    query: {
      type: 'string',
      description: 'Search conversation messages (user, peer, assistant) in this session by literal substring, 1–500 characters.'
    },
    seq: {
      type: 'integer',
      description: 'Read one conversation message in full (up to 8,000 characters) by seq, with neighboring conversation messages.'
    },
    before: { type: 'integer', description: 'With seq: preceding conversation messages to include, 0–10. Defaults to 1.' },
    after: { type: 'integer', description: 'With seq: following conversation messages to include, 0–10. Defaults to 1.' }
  } as const
}

function joinText(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

function extractMessages(events: readonly SessionEvent[]): RawMessage[] {
  const messages: RawMessage[] = []
  for (const event of events) {
    if (event.type === 'user/message') {
      const source = event.data.source
      if (source.kind !== 'user' && source.kind !== 'session-fleet') continue
      const isPeer = source.kind === 'session-fleet'
      const content = isPeer ? peerMessageBody(event.data) : event.data.content
      const fullText = joinText(content)
      if (!/\S/.test(fullText)) continue
      messages.push({
        seq: event.seq,
        role: isPeer ? 'peer' : 'user',
        ...(source.kind === 'session-fleet' ? { senderSessionId: source.senderSessionId } : {}),
        time: new Date(event.time).toISOString(),
        content,
        fullText
      })
    } else if (event.type === 'assistant/message') {
      const content = event.data.message.content
      const fullText = joinText(content)
      if (!/\S/.test(fullText)) continue
      messages.push({
        seq: event.seq,
        role: 'assistant',
        time: new Date(event.time).toISOString(),
        content,
        fullText
      })
    }
  }
  return messages
}

function formatMessage(message: RawMessage, max: number): InferValue<typeof MESSAGE_SCHEMA> {
  return {
    seq: message.seq,
    role: message.role,
    ...(message.senderSessionId === undefined ? {} : { senderSessionId: message.senderSessionId }),
    time: message.time,
    ...textPreview(message.content, max, '\n')
  }
}

function literalSnippet(text: string, needleLower: string): string {
  const index = text.toLowerCase().indexOf(needleLower)
  let start = Math.max(0, (index < 0 ? 0 : index) - 80)
  const first = text.charCodeAt(start)
  if (first >= 0xdc00 && first <= 0xdfff) start++
  return textPreview([{ type: 'text', text: (start === 0 ? '' : '…') + text.slice(start, start + SNIPPET_CLIP + 1) }], SNIPPET_CLIP).text
}

async function logPathOf(ctx: Context, sessionId: SessionId, signal: AbortSignal): Promise<string | undefined> {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) return undefined
  try {
    const snapshot: (SessionPersistenceSnapshot & { location?: { kind: string; path: string } }) | undefined = await persistence.stat(sessionId, { signal })
    return snapshot?.location?.path
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

async function pendingInboxOf(ctx: Context, sessionId: SessionId, signal: AbortSignal): Promise<InferValue<typeof PENDING_ITEM_SCHEMA>[] | undefined> {
  if (typeof ctx.sessionController.projections !== 'function') return undefined
  let view
  try {
    view = await ctx.sessionController.projections({ sessionId }, signal)
  } catch {
    signal.throwIfAborted()
    return undefined
  }
  signal.throwIfAborted()
  if (!view || view.kind !== 'sequenced') return undefined
  const raw = view.values.inbox
  if (!raw || typeof raw !== 'object') return undefined
  const inbox = raw as { 'next-step'?: unknown; 'next-turn'?: unknown }
  const queued = [
    ...(Array.isArray(inbox['next-step']) ? (inbox['next-step'] as UserMessage[]) : []),
    ...(Array.isArray(inbox['next-turn']) ? (inbox['next-turn'] as UserMessage[]) : [])
  ]
  const items = queued
    .filter((message): message is UserMessage & { source: Extract<UserMessage['source'], { kind: 'session-fleet' }> } => message?.source?.kind === 'session-fleet')
    .map(message => {
      const coordination = message.source.coordination
      return {
        messageId: message.id,
        senderSessionId: message.source.senderSessionId,
        kind: coordination?.kind ?? 'message',
        ...(coordination?.task === undefined ? {} : { task: coordination.task }),
        summary: peerMessageSummary(message, PENDING_CLIP).text
      }
    })
  return items.length === 0 ? undefined : items
}

function validate(args: InspectArgs, maxRows: number): void {
  if (args.query !== undefined && args.seq !== undefined) throw new Error('query and seq cannot be used together')
  if (args.seq !== undefined) {
    if (args.limit !== undefined) throw new Error('limit is not valid with seq')
    if (!Number.isSafeInteger(args.seq) || args.seq < 0) throw new Error('seq must be a nonnegative safe integer')
    for (const key of ['before', 'after'] as const) {
      if (args[key] !== undefined && (!Number.isSafeInteger(args[key]) || args[key] < 0 || args[key] > CONTEXT_MAX))
        throw new Error(key + ' must be an integer from 0 through ' + CONTEXT_MAX)
    }
    return
  }
  if (args.before !== undefined || args.after !== undefined) throw new Error('before and after are only valid with seq')
  if (args.query !== undefined) literalQuery(args.query)
  if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > maxRows))
    throw new Error('limit must be an integer from 1 through ' + maxRows)
}

function assertHeader(actualId: string, origin: string | undefined, requested: string, includeSubagents: boolean): void {
  if (actualId !== requested) throw new Error('Session lookup returned a different session')
  if (origin === 'subagent' && !includeSubagents) throw new Error('Subagent sessions are hidden by default')
}

function titleFrom(rowTitle: unknown, events: readonly SessionEvent[]): string | undefined {
  if (typeof rowTitle === 'string' && rowTitle.trim().length > 0) return rowTitle.trim()
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'session/title') {
      const data = event.data as { title?: unknown }
      if (typeof data?.title === 'string' && data.title.trim().length > 0) return data.title.trim()
    }
  }
  return undefined
}

/** Read a session's conversation overview, message search, or single message without starting it. */
export async function inspectSession(ctx: Context, config: InspectionConfig, args: InspectArgs, signal: AbortSignal): Promise<InferValue<typeof INSPECT_OUTPUT_SCHEMA>> {
  validate(args, config.maxListRows)
  const listed = await ctx.sessionController.list({}, signal)
  signal.throwIfAborted()
  const row = listed.items.find(item => item.sessionId === args.session_id)
  if (row === undefined) throw new Error('Session is not accessible through the Host')
  if (row.origin === 'subagent' && !config.includeSubagents) throw new Error('Subagent sessions are hidden by default')
  const sessionId = row.sessionId
  const snapshot = await ctx.sessionQuery.readSession(sessionId)
  signal.throwIfAborted()
  const { session: meta, events } = snapshot
  assertHeader(meta.id, meta.origin, args.session_id, config.includeSubagents)
  const messages = extractMessages(events)

  if (args.seq !== undefined) {
    const index = messages.findIndex(item => item.seq === args.seq)
    if (index < 0) throw new Error(`No conversation message at seq ${args.seq}. Omit seq for an overview or use query to search messages, or read logPath for raw events.`)
    const before = args.before ?? 1
    const after = args.after ?? 1
    const neighbors = [...messages.slice(Math.max(0, index - before), index), ...messages.slice(index + 1, index + 1 + after)]
    return {
      sessionId: meta.id,
      message: formatMessage(messages[index]!, READ_TEXT_CLIP),
      context: neighbors.map(item => formatMessage(item, MESSAGE_CLIP))
    }
  }

  if (args.query !== undefined) {
    const query = literalQuery(args.query)
    const needleLower = query.toLowerCase()
    const limit = args.limit ?? Math.min(10, config.maxListRows)
    const matched = messages.filter(item => item.fullText.toLowerCase().includes(needleLower))
    return {
      sessionId: meta.id,
      matches: matched.slice(0, limit).map(item => ({
        seq: item.seq,
        role: item.role,
        ...(item.senderSessionId === undefined ? {} : { senderSessionId: item.senderSessionId }),
        time: item.time,
        snippet: literalSnippet(item.fullText, needleLower)
      })),
      totalMatches: matched.length
    }
  }

  const limit = args.limit ?? Math.min(6, config.maxListRows)
  const recentSlice = messages.slice(-limit)
  const recentMessages = recentSlice.map((item, idx) => formatMessage(item, idx === recentSlice.length - 1 && item.role === 'assistant' ? LAST_REPLY_CLIP : MESSAGE_CLIP))
  const firstPromptRaw = messages.find(item => item.role === 'user' || item.role === 'peer')
  const firstPrompt = firstPromptRaw !== undefined && !recentSlice.some(item => item.seq === firstPromptRaw.seq) ? formatMessage(firstPromptRaw, FIRST_PROMPT_CLIP) : undefined
  const title = titleFrom(row.projections?.values.title, events)
  const [logPath, pendingInbox] = await Promise.all([logPathOf(ctx, sessionId, signal), pendingInboxOf(ctx, sessionId, signal)])

  return {
    sessionId: meta.id,
    ...(title === undefined ? {} : { title }),
    ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
    running: row.running,
    updatedAt: new Date(events.at(-1)?.time ?? meta.createdAt).toISOString(),
    ...(logPath === undefined ? {} : { logPath }),
    messageCount: messages.length,
    ...(firstPrompt === undefined ? {} : { firstPrompt }),
    recentMessages,
    ...(pendingInbox === undefined ? {} : { pendingInbox })
  }
}
