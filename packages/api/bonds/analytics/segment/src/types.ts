/**
 * Types for the Segment analytics provider and the Segment HTTP Tracking API
 * messages it sends.
 *
 * @module
 */

import type {
  AnalyticsEvent,
  AnalyticsPageView,
  AnalyticsProvider,
  AnalyticsUserProps,
} from '@molecule/api-analytics'

/**
 * Segment's per-destination switches, sent as `integrations` on every message
 * (for example `{ All: true, Mixpanel: false }`).
 */
export type SegmentIntegrations = Record<string, boolean | Record<string, unknown>>

/** Options for {@link createProvider}. Every field is optional. */
export interface SegmentAnalyticsOptions {
  /** Segment source write key. Defaults to `$SEGMENT_WRITE_KEY`, read on every call. */
  writeKey?: string
  /**
   * Tracking API base URL including `/v1`. Defaults to `$SEGMENT_BASE_URL`, then
   * `https://api.segment.io/v1`. EU workspaces use `https://events.eu1.segmentapis.com/v1`.
   */
  baseUrl?: string
  /** Fields merged into every message's `context` (for example `{ app: { name, version } }`). */
  context?: Record<string, unknown>
  /** Destination switches sent as `integrations` on every message. */
  integrations?: SegmentIntegrations
  /** Retries after the first attempt for network errors, 408/410/429/460 and retryable 5xx (default 2). */
  maxRetries?: number
  /** First retry delay in ms; doubles per attempt (default 500). */
  retryBaseMs?: number
  /** Longest wait before one retry, including a `Retry-After` the server asks for (default 10 000 ms). */
  maxRetryDelayMs?: number
  /** Per-request timeout in ms (default 10 000). `0` disables the timeout. */
  timeoutMs?: number
}

/** The identity a Segment message is attributed to. Segment needs at least one of the two. */
export interface SegmentIdentity {
  /** Your app's user id. */
  userId?: string
  /** An id for a visitor who is not signed in (merged into the user on `identify`). */
  anonymousId?: string
}

/** Extra options for {@link SegmentAnalyticsProvider.identify}. */
export interface SegmentIdentifyOptions {
  /** The visitor's pre-login `anonymousId`, so Segment merges that history into the user. */
  anonymousId?: string
}

/** The `context` object sent on every message. */
export interface SegmentContext extends Record<string, unknown> {
  /** The library that sent the message. */
  library: { name: string }
}

/** Fields every Segment message carries. */
export interface SegmentMessageBase {
  /** The user id, when the call had one. */
  userId?: string
  /** The anonymous id; `'anonymous'` when the call had neither id. */
  anonymousId?: string
  /** When the call happened (ISO 8601). */
  timestamp: string
  /** Unique id Segment de-duplicates on, so a retried request is never counted twice. */
  messageId: string
  /** Library and caller-supplied context. */
  context: SegmentContext
  /** Destination switches, when configured. */
  integrations?: SegmentIntegrations
}

/** A Segment `identify` message. */
export interface SegmentIdentifyMessage extends SegmentMessageBase {
  /** Message type. */
  type: 'identify'
  /** The user's traits (including `email` and `name` when given). */
  traits: Record<string, unknown>
}

/** A Segment `track` message. */
export interface SegmentTrackMessage extends SegmentMessageBase {
  /** Message type. */
  type: 'track'
  /** The event name. */
  event: string
  /** The event properties. */
  properties: Record<string, unknown>
}

/** A Segment `page` message. */
export interface SegmentPageMessage extends SegmentMessageBase {
  /** Message type. */
  type: 'page'
  /** The page name, when given. */
  name?: string
  /** The page category, when given. */
  category?: string
  /** Page properties (`url`, `path`, `referrer` and custom properties). */
  properties: Record<string, unknown>
}

/** A Segment `group` message. */
export interface SegmentGroupMessage extends SegmentMessageBase {
  /** Message type. */
  type: 'group'
  /** The group (account, company, organization) id. */
  groupId: string
  /** The group's traits. */
  traits: Record<string, unknown>
}

/** Any message the provider sends. */
export type SegmentMessage =
  SegmentIdentifyMessage | SegmentTrackMessage | SegmentPageMessage | SegmentGroupMessage

/** One call inside {@link SegmentAnalyticsProvider.batch}, in the core's own shapes. */
export type SegmentBatchItem =
  | { type: 'identify'; user: AnalyticsUserProps; anonymousId?: string }
  | { type: 'track'; event: AnalyticsEvent }
  | { type: 'page'; pageView: AnalyticsPageView }
  | {
      type: 'group'
      groupId: string
      traits?: Record<string, unknown>
      identity?: SegmentIdentity
    }

/** The parsed body of a non-2xx Segment response. */
export interface SegmentErrorBody {
  /** Human-readable message (`message`, or `error` when that is what Segment sent). */
  message?: string
  /** Machine-readable error code, when present. */
  code?: string
}

/** An analytics provider backed by the Segment HTTP Tracking API. */
export interface SegmentAnalyticsProvider extends AnalyticsProvider {
  /**
   * Sends an `identify` call: the user's traits (plus `email` / `name`) under `userId`.
   * Pass `{ anonymousId }` to merge the visitor's pre-login history into the user.
   */
  identify(user: AnalyticsUserProps, options?: SegmentIdentifyOptions): Promise<void>
  /** Sends a `track` call. Without `userId` or `anonymousId` it is sent as `anonymousId: 'anonymous'`. */
  track(event: AnalyticsEvent): Promise<void>
  /** Sends a `page` call. Without `userId` or `anonymousId` it is sent as `anonymousId: 'anonymous'`. */
  page(pageView: AnalyticsPageView): Promise<void>
  /**
   * Sends a `group` call associating a user with a group. Segment needs the user:
   * pass `identity` (`{ userId }` or `{ anonymousId }`); without it the call is
   * attributed to `anonymousId: 'anonymous'`.
   */
  group(
    groupId: string,
    traits?: Record<string, unknown>,
    identity?: SegmentIdentity,
  ): Promise<void>
  /** Sends several calls in one `/batch` request (500 KB at most). An empty list sends nothing. */
  batch(items: SegmentBatchItem[]): Promise<void>
}
