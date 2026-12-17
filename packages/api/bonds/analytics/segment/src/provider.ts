/**
 * The Segment analytics provider: each `identify` / `track` / `page` /
 * `group` call is one request to the Segment HTTP Tracking API, and `batch`
 * sends several calls in one `/batch` request.
 *
 * @module
 */

import { buildMessage, encodeBatch, encodeMessage } from './messages.js'
import { sendToSegment } from './transport.js'
import type {
  SegmentAnalyticsOptions,
  SegmentAnalyticsProvider,
  SegmentBatchItem,
} from './types.js'

/** The event `trackBondFailure` emits; its own failures are never reported again. */
const BOND_FAILURE_EVENT = 'bond.failure'

/**
 * Creates a Segment analytics provider.
 *
 * Nothing is read up front: the write key (`writeKey` option, else
 * `SEGMENT_WRITE_KEY`) and base URL (`baseUrl` option, else
 * `SEGMENT_BASE_URL`, else `https://api.segment.io/v1`) are resolved on every
 * call. Each call resolves once Segment accepted it and rejects on failure, so
 * fire-and-forget call sites add `.catch()`.
 *
 * @param options - Write key, base URL, shared `context` / `integrations`, retry and timeout settings.
 * @returns The provider.
 */
export function createProvider(options: SegmentAnalyticsOptions = {}): SegmentAnalyticsProvider {
  const send = async (item: SegmentBatchItem): Promise<void> => {
    const body = encodeMessage(buildMessage(item, options), new Date())
    await sendToSegment(
      {
        endpoint: item.type,
        body,
        reportFailure: !(item.type === 'track' && item.event.name === BOND_FAILURE_EVENT),
      },
      options,
    )
  }

  return {
    identify: (user, identifyOptions) =>
      send({ type: 'identify', user, anonymousId: identifyOptions?.anonymousId }),
    track: (event) => send({ type: 'track', event }),
    page: (pageView) => send({ type: 'page', pageView }),
    group: (groupId, traits, identity) => send({ type: 'group', groupId, traits, identity }),
    async batch(items: SegmentBatchItem[]): Promise<void> {
      if (items.length === 0) return
      const messages = items.map((item) => buildMessage(item, options))
      await sendToSegment(
        { endpoint: 'batch', body: encodeBatch(messages, new Date()), reportFailure: true },
        options,
      )
    },
  }
}

/**
 * The default provider, configured from `SEGMENT_WRITE_KEY` /
 * `SEGMENT_BASE_URL`. Both are read on every call, so env loaded after import
 * still applies; a call with no write key rejects with a `config.notConfigured`
 * error.
 */
export const provider: SegmentAnalyticsProvider = createProvider()
