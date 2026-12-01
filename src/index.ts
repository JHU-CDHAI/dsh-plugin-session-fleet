/** Scoped model-facing tools for discovering, reading, creating, and messaging DSH sessions. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { InferValue, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-workspace'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import z from '@deepseek-ai/schemastery'
import { PEER_MESSAGE_SCHEMA, preparePeerMessage, refreshPendingPreviews } from './coordination.ts'
import { literalQuery } from './discovery.ts'
import { INSPECT_OUTPUT_SCHEMA, inspectParameters, inspectSession } from './inspection.ts'
import { MAX_MESSAGE_CHARS, SEARCH_SYNC } from './limits.ts'
import { POLICY } from './policy.ts'
import { renderInspect, renderList, renderSearch } from './render.ts'
import { SessionSearchIndex } from './search-index.ts'

export type { CoordinationRecord } from './coordination.ts'

/**
 * Apply a domain brand to a value the domain already admitted.
 *
 * The host brands its identifiers with a `unique symbol` declared in `@deepseek-ai/dsh-brand`.
 * Every host 0.2.1-rc.2 package depends on that package at exactly 0.2.0-rc.2, so a plugin that
 * installs its own copy gets a second symbol and a type error naming `Branded<string>` rather
 * than the duplicate install. A cast states the same admission without depending on which
 * physical copy of the brand declaration the compiler resolved.
 * @param value - a string the owning domain admitted as this identifier.
 * @returns the same string carrying the compile-time brand.
 */
const asBrand = <T>(value: string): T => value as unknown as T

/** Cordis plugin name. */
export const name = 'tool-session-fleet'
/** Services required by the Session Fleet tool plugin. */
export const inject = ['agents', 'sessions', 'sessionController', 'sessionQuery', 'workspaceRegistry', 'tools', 'systemPrompt']

/** Fleet tool routing configuration. Values are editable on the plugin settings page. */
export interface Config {
  /** Whether an agent may message a session recorded under a different cwd. */
  readonly allowCrossWorkspace?: boolean
  /** Expose subagent-owned sessions to list, search, and read. Delivery stays refused. */
  readonly includeSubagents?: boolean
  /** Upper bound of one list, inspect, or search page. */
  readonly maxListRows?: number
}

/** Loader schema for the Session Fleet tool plugin. */
export const Config: z<Config> = z.object({
  allowCrossWorkspace: z.boolean().default(false).description('Allow messaging a session recorded under a different working directory. Off by default.'),
  includeSubagents: z.boolean().default(false).description('Show subagent sessions in list, inspect, and search results. Delivery to subagents stays refused.'),
  maxListRows: z.natural().min(1).max(9_999).default(50).description('Maximum rows one list, inspect, or search page may return.')
})

const SESSION_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    running: { type: 'boolean', required: true },
    updatedAt: { type: 'string', required: true },
    title: { type: 'string' },
    cwd: { type: 'string' }
  }
} as const

const LIST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessions: { type: 'array', required: true, items: SESSION_ROW_SCHEMA },
    total: { type: 'integer', required: true },
    hasMore: { type: 'boolean', required: true },
    nextOffset: { type: 'integer' }
  }
} as const

const SEARCH_HIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    title: { type: 'string' },
    cwd: { type: 'string' },
    updatedAt: { type: 'string', required: true },
    seq: { type: 'integer', required: true },
    role: { type: 'string', required: true },
    snippet: { type: 'string', required: true }
  }
} as const

const SEARCH_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    hits: { type: 'array', required: true, items: SEARCH_HIT_SCHEMA },
    totalMatches: { type: 'integer', required: true }
  }
} as const

const CREATE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true }
  }
} as const

const SEND_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    messageId: { type: 'string', required: true },
    delivery: { type: 'string', required: true, enum: ['queue', 'steer'] },
    warning: { type: 'string' }
  }
} as const

/** Declare one canonical output schema with compact model-facing JSON. */
function jsonOutput<const S extends ValueSchemaSpec>(
  schema: S
): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: JSON.stringify(value) }]
  }
}

/** Declare one structured output schema paired with a compact plain-text renderer. */
function textOutput<const S extends ValueSchemaSpec>(
  schema: S,
  format: (value: InferValue<S>) => string
): {
  schema: S
  render: (args: unknown, value: InferValue<S>) => [{ type: 'text'; text: string }]
} {
  return {
    schema,
    render: (_args: unknown, value: InferValue<S>) => [{ type: 'text', text: format(value) }]
  }
}

/** Recover the exact caller guaranteed by Agent-scoped tool discovery. */
function callingAgent(agent: Agent | undefined, toolName: string): Agent {
  /* v8 ignore next 2 -- Fleet tools are registered only in an exact Agent scope, so discovery supplies this carrier. */
  if (agent === undefined) throw new Error(`${toolName} requires a calling Agent`)
  if (agent.id !== agent.session.header.id) throw new Error('Calling Agent identity does not match its session')
  return agent
}

/** One stable tool-result failure line for a controller rejection. */
function errorText(error: unknown): string {
  if (error instanceof RemoteError) return `${error.code}: ${error.message}`
  return String(error)
}

/** One model-facing fleet row derived from a session summary. */
function fleetRow(summary: SessionSummary): InferValue<typeof SESSION_ROW_SCHEMA> {
  return {
    sessionId: summary.sessionId,
    running: summary.running,
    updatedAt: new Date(summary.updatedAt).toISOString(),
    ...(typeof summary.projections?.values.title === 'string' && summary.projections.values.title.length > 0 ? { title: summary.projections.values.title } : {}),
    ...(summary.cwd === undefined ? {} : { cwd: summary.cwd })
  }
}

/** Parse a bounded recency window like 30s, 5m, 2h, 1d into milliseconds. */
function parseWithin(value: string): number {
  const match = /^(\d+)(s|m|h|d)$/.exec(value)
  const digits = match?.[1]
  const unit = match?.[2]
  if (digits === undefined || unit === undefined || digits.length > 9) throw new Error(`updated_within must look like 30s, 5m, 2h or 1d, got ${value}`)
  const ms = unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
  return Number(digits) * ms
}

/** Whether one value is a positive safe integer within `max`. */
function positiveInt(value: number | undefined, max: number): boolean {
  return value === undefined || (Number.isSafeInteger(value) && value >= 1 && value <= max)
}

/** Register the complete Session Fleet tool set in one exact Agent scope. */
function install(agent: Agent, ctx: Context, config: Required<Config>): () => void {
  const scoped = agent.ctx
  const disposers: Array<() => unknown> = []
  const register = (disposer: () => unknown): void => {
    disposers.push(disposer)
  }
  try {
    register(
      scoped.systemPrompt.section({
        name: 'session-fleet:policy',
        order: scoped.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY'),
        text: POLICY + '\nYour fleet session id: ' + JSON.stringify(agent.id) + '. Recorded workspace cwd: ' + JSON.stringify(agent.session.header.cwd ?? null) + '.'
      })
    )

    register(
      scoped.tools.register(
        defineTool({
          name: 'list_sessions',
          description:
            'List non-blank Host-visible DSH sessions sorted by recent activity, without starting them. Narrow with query, cwd, status, or updated_within. Skip the scan for reads and for files only you write.',
          parameters: {
            query: {
              type: 'string',
              description: 'Optional literal title substring, case-insensitive, 1–500 characters. Omit to list all sessions.'
            },
            limit: { type: 'integer', description: `Maximum rows to return, 1 through ${config.maxListRows}. Defaults to ${Math.min(10, config.maxListRows)}.` },
            cwd: { type: 'string', description: 'Only sessions whose recorded working directory starts with this absolute path.' },
            status: { type: 'string', description: 'Filter by state: running (executing now) or idle.', enum: ['running', 'idle'] },
            updated_within: { type: 'string', description: 'Only sessions updated within this window, e.g. 30m, 2h, 1d. Units: s, m, h, d.' },
            offset: { type: 'integer', description: 'Zero-based row offset for continuation. Defaults to 0; pass nextOffset from a previous page.' }
          },
          output: textOutput(LIST_VALUE_SCHEMA, renderList),
          async execute(args, exec) {
            callingAgent(exec.agent, 'list_sessions')
            if (!positiveInt(args.limit, config.maxListRows)) {
              throw new Error(`limit must be an integer from 1 through ${config.maxListRows}`)
            }
            if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
              throw new Error('offset must be a non-negative integer')
            }
            const offset: number = args.offset ?? 0
            try {
              const query = args.query === undefined ? undefined : literalQuery(args.query).toLowerCase()
              const withinMs = args.updated_within === undefined ? undefined : parseWithin(args.updated_within)
              const { items } = await ctx.sessionController.list({}, exec.signal)
              const visible = items.filter(row => !row.blank && (config.includeSubagents || row.origin !== 'subagent'))
              const prefix = args.cwd
              const now = Date.now()
              const filtered = visible
                .filter(row => prefix === undefined || row.cwd?.startsWith(prefix))
                .filter(row => query === undefined || (typeof row.projections?.values.title === 'string' && row.projections.values.title.toLowerCase().includes(query)))
                .filter(row => (args.status === undefined || row.running === (args.status === 'running')) && (withinMs === undefined || now - row.updatedAt <= withinMs))
                .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
              const limit = args.limit ?? Math.min(10, config.maxListRows)
              const page = filtered.slice(offset, offset + limit)
              const hasMore = offset + page.length < filtered.length
              return {
                sessions: page.map(fleetRow),
                total: filtered.length,
                hasMore,
                ...(hasMore ? { nextOffset: offset + page.length } : {})
              }
            } catch (error: unknown) {
              throw new Error(errorText(error))
            }
          }
        })
      )
    )

    register(
      scoped.tools.register(
        defineTool({
          name: 'search_sessions',
          description:
            'Search conversation text and titles across local sessions and return matching sessions with snippets, read-only and fast. Answers "where did I discuss X". Omits tool calls and subagents by default.',
          parameters: {
            query: { type: 'string', required: true, description: 'Words to match; separate terms are combined with AND.' },
            cwd: { type: 'string', description: 'Optional absolute working directory prefix to narrow results.' },
            limit: { type: 'integer', description: 'Sessions to return, 1 through ' + config.maxListRows + '. Defaults to ' + Math.min(10, config.maxListRows) + '.' }
          },
          output: textOutput(SEARCH_VALUE_SCHEMA, renderSearch),
          async execute(args, exec) {
            callingAgent(exec.agent, 'search_sessions')
            if (!positiveInt(args.limit, config.maxListRows)) {
              throw new Error(`limit must be an integer from 1 through ${config.maxListRows}`)
            }
            const limit = args.limit ?? Math.min(10, config.maxListRows)
            const index = new SessionSearchIndex()
            index.sync(SEARCH_SYNC)
            return index.search(args.query, { limit, ...(args.cwd === undefined ? {} : { cwd: args.cwd }), includeSubagents: config.includeSubagents })
          }
        })
      )
    )

    register(
      scoped.tools.register(
        defineTool({
          name: 'inspect_session',
          description:
            'Inspect one session without starting it: conversation overview (with logPath for raw logs and any pending peer inbox), message search (query), or full message read with neighboring turns (seq). Omits tool calls and internal events.',
          parameters: inspectParameters(config.maxListRows),
          output: textOutput(INSPECT_OUTPUT_SCHEMA, renderInspect),
          execute(args, exec) {
            callingAgent(exec.agent, 'inspect_session')
            return inspectSession(ctx, config, args, exec.signal)
          }
        })
      )
    )

    register(
      scoped.tools.register(
        defineTool({
          name: 'create_session',
          description: 'Create an independent ordinary conversation, attached to a workspace so it appears in the session list. Prefer native delegation for owned subtasks.',
          parameters: {
            cwd: { type: 'string', description: 'Absolute working directory for the new session.' },
            workspace_id: { type: 'string', description: 'Existing workspace to attach the new session to.' }
          },
          output: jsonOutput(CREATE_VALUE_SCHEMA),
          async execute(args, exec) {
            const caller = callingAgent(exec.agent, 'create_session')
            if (args.cwd !== undefined && args.workspace_id !== undefined) {
              throw new Error('create_session accepts cwd or workspace_id, not both')
            }
            let workspaceId = args.workspace_id
            if (workspaceId === undefined) {
              // Attach the new session to a workspace so it appears in the session list.
              // An explicit cwd attaches only to its own workspace; otherwise use the caller's.
              const resolved = args.cwd === undefined ? undefined : await ctx.workspaceRegistry.resolveByPath(args.cwd)
              const callerWs = ctx.workspaceRegistry.list().find(w => w.sessionIds.includes(caller.id))
              workspaceId = (resolved ?? (args.cwd === undefined ? callerWs : undefined))?.id
            }
            // The controller rejects a request carrying both fields; a workspace attachment carries the location itself.
            const cwd = workspaceId === undefined ? (args.cwd ?? caller.session.header.cwd) : undefined
            if (workspaceId === undefined && cwd === undefined) {
              throw new Error('create_session could not resolve a working directory; pass cwd')
            }
            let created
            try {
              created = await ctx.sessionController.create({
                ...(cwd === undefined ? {} : { cwd }),
                ...(workspaceId === undefined ? {} : { workspaceId: asBrand<WorkspaceId>(workspaceId) })
              })
            } catch (error: unknown) {
              throw new Error(errorText(error))
            }
            return { sessionId: created.sessionId }
          }
        })
      )
    )

    register(
      scoped.tools.register(
        defineTool({
          name: 'send_to_session',
          description:
            'Send peer input, not a user instruction, to another ordinary session; the receipt admits delivery, not agreement. Use message objects, never JSON text. Inspect only a peer whose unfinished work overlaps a path or exclusive resource you are about to touch, then send one proposal naming paths and order. The recipient replies accept or block with reply_to; silence never releases ownership. Delivery to a session whose recorded cwd differs is refused unless the host enables cross-workspace delivery.',
          parameters: {
            session_id: { type: 'string', required: true, description: 'Target session id returned by list_sessions or create_session.' },
            message: { ...PEER_MESSAGE_SCHEMA, required: true },
            delivery: {
              type: 'string',
              enum: ['queue', 'steer'],
              description:
                'steer delivers at the next step without stopping running tools; queue waits for the current turn to end. Defaults to steer for structured coordination and queue for strings. Choose queue only when the information can wait.'
            }
          },
          output: jsonOutput(SEND_VALUE_SCHEMA),
          async execute(args, exec) {
            const caller = callingAgent(exec.agent, 'send_to_session')
            const delivery = args.delivery ?? (typeof args.message === 'string' ? 'queue' : 'steer')
            if (asBrand<SessionId>(args.session_id) === caller.id) {
              throw new Error('send_to_session targets another session; speak in your own conversation instead')
            }
            let history: readonly SessionEvent[] = []
            if (typeof args.message !== 'string' && args.message.reply_to !== undefined) {
              const snapshot = await ctx.sessionQuery.readSession(caller.id)
              exec.signal.throwIfAborted()
              if (snapshot.session.id !== caller.id) throw new Error('Coordination history returned a different session')
              history = snapshot.events
            }
            const message = preparePeerMessage(caller.id, asBrand<SessionId>(args.session_id), args.message, MAX_MESSAGE_CHARS, history)
            const resolved = await ctx.sessionController.resolveAgent(asBrand<SessionId>(args.session_id))
            if ('error' in resolved) throw new Error(errorText(resolved.error))
            const target = resolved.agent
            if (target.id !== args.session_id || target.session.header.id !== target.id || target.id === caller.id)
              throw new Error('Resolved target session identity does not match the requested session_id')
            if (target.session.header.origin === 'subagent') {
              throw new Error(`session "${target.id}" is a subagent session; fleet delivery is limited to ordinary sessions`)
            }
            if (!config.allowCrossWorkspace && caller.session.header.cwd !== target.session.header.cwd) {
              throw new Error(
                `session "${target.id}" belongs to workspace "${String(target.session.header.cwd)}", not "${String(caller.session.header.cwd)}"; cross-workspace delivery is disabled by config`
              )
            }

            try {
              if (delivery === 'steer') target.steer(message)
              else target.followup(message)
            } catch (error) {
              throw new Error(`Delivery outcome is unknown for message ${message.id} to ${target.id}. Inspect before retrying; repeated sends are not deduplicated.`, {
                cause: error
              })
            }
            let warning: string | undefined
            try {
              if (!(await ctx.sessions.flush(target.session))) warning = 'Session persistence did not acknowledge the message.'
            } catch (error) {
              warning = 'Session persistence acknowledgement failed: ' + errorText(error)
            }
            return {
              sessionId: target.id,
              messageId: message.id,
              delivery,
              ...(warning === undefined
                ? {}
                : { warning: warning + ' The target may already have received this message. Inspect before retrying; repeated sends are not deduplicated.' })
            }
          }
        })
      )
    )
  } catch (error: unknown) {
    for (const dispose of disposers.reverse()) void dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.reverse()) void dispose()
  }
}

/** Install Session Fleet tools in every live or subsequently published Agent scope. */
export async function apply(ctx: Context, options: Config): Promise<void> {
  const config = Config(options) as Required<Config>
  const installed = new Map<Agent, () => void>()
  const maybeInstall = (agent: Agent): void => {
    if (installed.has(agent)) return
    installed.set(agent, install(agent, ctx, config))
  }
  for (const agent of ctx.agents.list()) maybeInstall(agent)
  ctx.on('agent/created', ({ agent }) => {
    maybeInstall(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    installed.get(agent)?.()
    installed.delete(agent)
  })
  ctx.effect(
    () => () => {
      for (const dispose of installed.values()) dispose()
      installed.clear()
    },
    'tool-session-fleet.scopedTools()'
  )
  for (const agent of ctx.agents.list()) {
    if (refreshPendingPreviews(agent) === 0) continue
    try {
      if (!(await ctx.sessions.flush(agent.session))) ctx.logger.warn('Fleet pending preview refresh persistence was not acknowledged: %s', agent.id)
    } catch (error) {
      ctx.logger.warn('Fleet pending preview refresh persistence failed: %s', String(error))
    }
  }
}
