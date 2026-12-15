/**
 * Types for the Svelte log viewer — the Svelte counterpart of
 * `@molecule/app-log-viewer-react`'s types, same props and DOM.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Severity level of a log entry, ordered from lowest to highest. */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

/** Shape of a single structured log entry rendered by LogViewer. */
export interface LogEntry {
  id: string
  /** ISO timestamp or formatted string (React's `ReactNode`: text, or a snippet rendering a node). */
  timestamp: Snippet | string | number
  /** Severity level. */
  level: LogLevel
  /** Single-line message. */
  message: Snippet | string | number
  /** Optional service / component label (e.g. "auth-api"). */
  service?: Snippet | string | number
  /** Optional trace id / request id. */
  traceId?: Snippet | string | number
  /** Optional structured data shown in the expandable panel. */
  data?: unknown
}

/** Props for {@link LogViewer}. */
export interface LogViewerProps {
  entries: LogEntry[]
  /** Called when an entry expands/collapses. */
  onToggle?: (id: string, expanded: boolean) => void
  /** Extra classes on the list wrapper. */
  className?: string
  /** Empty-state content. */
  emptyState?: Snippet
  /** Optional content rendered inside the log list wrapper after entries. */
  children?: Snippet | string
}
