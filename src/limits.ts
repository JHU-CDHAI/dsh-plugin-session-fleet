/** Fixed limits the tools apply without exposing them as configuration. */

/** Upper bound of one send_to_session message body in UTF-16 code units. */
export const MAX_MESSAGE_CHARS = 20_000

/** Work one search_sessions call may spend keeping its index current. */
export const SEARCH_SYNC = {
  maxSessions: 50,
  budgetMs: 3000
} as const
