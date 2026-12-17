/**
 * Microsoft Teams implementation of the molecule {@link ChannelProvider}
 * interface.
 *
 * Two outbound transports, chosen by the recipient string:
 *
 * - `"webhook"` — POSTs an Adaptive Card to a Power Automate Workflows
 *   "Post to a channel when a webhook request is received" URL
 *   (`TEAMS_WEBHOOK_URL`). The workflow answers `202 Accepted` and posts the
 *   card itself, so the returned `messageId` is the workflow run id.
 * - `"<teamId>/<channelId>"` — POSTs a `chatMessage` to Microsoft Graph
 *   (`/teams/{teamId}/channels/{channelId}/messages`, or `/replies` under a
 *   root message when `thread_id` is set) with a delegated bearer token
 *   (`TEAMS_ACCESS_TOKEN` or a token function).
 *
 * Inbound requests come from a Teams outgoing webhook: the raw body is
 * signed with HMAC-SHA256 keyed by the base64-DECODED security token and
 * sent as `Authorization: HMAC <base64>`. Activities are normalised into
 * {@link InboundMessage}.
 *
 * Everything goes through global `fetch` and `node:crypto` — no Microsoft
 * SDK. Secrets are read on every call, never at import time, and neither
 * the token nor the webhook URL (which embeds a signature) ever appears in
 * an error message.
 *
 * @module
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import type {
  ChannelAttachment,
  ChannelFeatures,
  ChannelProvider,
  ChannelRecipient,
  InboundMessage,
  OutboundMessage,
  SendResult,
} from '@molecule/api-channel'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  AdaptiveCard,
  AdaptiveCardElement,
  AdaptiveCardOpenUrlAction,
  TeamsChannelConfig,
  TeamsErrorBody,
  TeamsGraphMessageRequest,
  TeamsOutgoingWebhookReply,
  TeamsWorkflowPayload,
} from './types.js'

/** Microsoft Graph v1.0 base URL. Override with `TEAMS_BASE_URL` or `config.baseUrl`. */
export const TEAMS_DEFAULT_BASE_URL = 'https://graph.microsoft.com/v1.0'

/** Recipient string that routes a message to the configured Workflows webhook URL. */
export const TEAMS_WEBHOOK_RECIPIENT = 'webhook'

/** Bond id reported to `trackBondFailure`. */
const BOND_ID = 'channel-teams'

/** Default per-request timeout. */
const DEFAULT_TIMEOUT_MS = 10_000

/** Longest vendor error detail kept in an error message. */
const MAX_ERROR_DETAIL = 300

/** Adaptive Card content type shared by Graph and Workflows attachments. */
const ADAPTIVE_CARD_CONTENT_TYPE = 'application/vnd.microsoft.card.adaptive'

/**
 * A non-2xx (or unusable) response from Microsoft Graph or a Power Automate
 * Workflows webhook.
 *
 * `status` is the HTTP status, `code` is the vendor's machine-readable
 * `error.code` (`Forbidden`, `InvalidAuthenticationToken`,
 * `TriggerInputSchemaMismatch`, …) when the body carried one, `body` is the
 * flattened error body, and `retryAfterSeconds` is the `Retry-After` header
 * on a throttled (429/503) response. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: the status describes OUR request to Microsoft
 * (a 401 is an expired token, a 403 a missing `ChannelMessage.Send`
 * permission), not the caller's request to the app, so API middleware falls
 * through to its generic 500 instead of echoing it.
 */
export class TeamsApiError extends Error {
  /** HTTP status of the vendor response. */
  readonly status: number
  /** Vendor error code from the body, when present. */
  readonly code: string | undefined
  /** The flattened error body, when the response was JSON. */
  readonly body: TeamsErrorBody | undefined
  /** Seconds to wait before retrying, from the `Retry-After` header. */
  readonly retryAfterSeconds: number | undefined

  /**
   * Builds the error from a vendor response.
   *
   * @param status - HTTP status of the response.
   * @param body - The flattened error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   * @param retryAfterSeconds - Parsed `Retry-After` header, if any.
   */
  constructor(
    status: number,
    body: TeamsErrorBody | undefined,
    rawBody: string,
    retryAfterSeconds?: number,
  ) {
    const detail = (body?.message ?? (rawBody.trim() || 'no response body')).slice(
      0,
      MAX_ERROR_DETAIL,
    )
    super(`Microsoft Teams API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'TeamsApiError'
    this.status = status
    this.code = body?.code
    this.body = body
    this.retryAfterSeconds = retryAfterSeconds
  }
}

/** A parsed recipient: the Workflows webhook or a Graph team channel. */
type TeamsRoute = { kind: 'webhook' } | { kind: 'graph'; teamId: string; channelId: string }

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for a non-null object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Returns a value when it is a non-empty string.
 *
 * @param value - The value to test.
 * @returns The string, or `undefined`.
 */
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Flattens Graph's / Power Automate's `{ error: { code, message } }` body.
 *
 * @param parsed - The parsed response body.
 * @returns The flattened error body, or `undefined` when the shape does not match.
 */
const toErrorBody = (parsed: unknown): TeamsErrorBody | undefined => {
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined
  return {
    code: nonEmptyString(parsed.error.code),
    message: nonEmptyString(parsed.error.message),
  }
}

/**
 * Reads a numeric `Retry-After` header.
 *
 * @param response - The vendor response.
 * @returns Seconds to wait, or `undefined` when absent or not a number.
 */
const retryAfterOf = (response: Response): number | undefined => {
  const raw = response.headers.get('retry-after')
  if (!raw || !/^\d{1,6}$/.test(raw.trim())) return undefined
  return Number.parseInt(raw.trim(), 10)
}

/**
 * Whether a string is an absolute `https:` URL.
 *
 * @param value - The candidate URL.
 * @returns `true` for a parseable https URL.
 */
const isHttpsUrl = (value: string): boolean =>
  URL.canParse(value) && new URL(value).protocol === 'https:'

/**
 * Escapes the characters that would break a Markdown link label.
 *
 * @param label - The raw label.
 * @returns The escaped label.
 */
const escapeLinkLabel = (label: string): string => label.replace(/([[\]\\])/g, '\\$1')

/**
 * Parses a recipient into a transport route. The recipient is never echoed
 * back in errors: a caller that passes the webhook URL itself would
 * otherwise leak its signature into logs.
 *
 * @param to - The recipient string.
 * @returns The parsed route.
 * @throws {TypeError} When the recipient matches neither accepted format.
 */
function parseRecipient(to: ChannelRecipient): TeamsRoute {
  if (to === TEAMS_WEBHOOK_RECIPIENT) return { kind: 'webhook' }
  if (/^https?:\/\//i.test(to)) {
    throw new TypeError(
      'Teams recipient is a URL: pass "webhook" and set TEAMS_WEBHOOK_URL (or config.webhookUrl) instead. ' +
        'Workflows webhook URLs carry their own signature and are never accepted as recipients.',
    )
  }
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(to)
  if (match) return { kind: 'graph', teamId: match[1], channelId: match[2] }
  throw new TypeError(
    'Teams recipient must be "webhook" (posts through TEAMS_WEBHOOK_URL) or "<teamId>/<channelId>" ' +
      '(posts through Microsoft Graph with TEAMS_ACCESS_TOKEN).',
  )
}

/**
 * Renders a normalised attachment as Adaptive Card elements: an `Image` for
 * an https image URL, a Markdown link for any other https URL, plus the
 * caption. Inline `data` and non-https URLs cannot be shown in a card and
 * are dropped.
 *
 * @param attachment - The normalised attachment.
 * @returns The card elements (empty when the attachment cannot be rendered).
 */
function attachmentElements(attachment: ChannelAttachment): AdaptiveCardElement[] {
  if (!attachment.url || !isHttpsUrl(attachment.url)) return []
  const elements: AdaptiveCardElement[] = []
  if (attachment.contentType?.startsWith('image/')) {
    const altText = attachment.caption ?? attachment.filename
    elements.push({ type: 'Image', url: attachment.url, ...(altText ? { altText } : {}) })
  } else {
    const label = attachment.filename ?? new URL(attachment.url).hostname
    elements.push({
      type: 'TextBlock',
      text: `[${escapeLinkLabel(label)}](${attachment.url})`,
      wrap: true,
    })
  }
  if (attachment.caption) {
    elements.push({ type: 'TextBlock', text: attachment.caption, wrap: true, isSubtle: true })
  }
  return elements
}

/**
 * Renders the non-text parts of a message: attachment elements and
 * link buttons. Buttons only render for `kind: 'rich'` and only when their
 * `value` is an https URL (as `Action.OpenUrl`); a card posted without a
 * bot cannot deliver a click back, so other buttons are dropped.
 *
 * @param message - The outbound message.
 * @returns The extra body elements and actions.
 */
function renderExtras(message: OutboundMessage): {
  elements: AdaptiveCardElement[]
  actions: AdaptiveCardOpenUrlAction[]
} {
  const elements = (message.attachments ?? []).flatMap(attachmentElements)
  const actions =
    message.kind === 'rich'
      ? (message.buttons ?? [])
          .filter((button) => isHttpsUrl(button.value))
          .map((button): AdaptiveCardOpenUrlAction => ({
            type: 'Action.OpenUrl',
            title: button.label,
            url: button.value,
          }))
      : []
  return { elements, actions }
}

/**
 * Builds the Adaptive Card this provider posts for a message: the text as a
 * wrapping `TextBlock`, then images / file links for https attachments, then
 * `Action.OpenUrl` buttons for https-valued buttons on `kind: 'rich'`.
 *
 * @param message - The outbound message.
 * @returns The card, or `undefined` when nothing in the message can be rendered.
 */
export function buildAdaptiveCard(message: OutboundMessage): AdaptiveCard | undefined {
  const { elements, actions } = renderExtras(message)
  const body: AdaptiveCardElement[] = [
    ...(message.text ? [{ type: 'TextBlock' as const, text: message.text, wrap: true }] : []),
    ...elements,
  ]
  if (body.length === 0 && actions.length === 0) return undefined
  return {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    type: 'AdaptiveCard',
    version: '1.4',
    body,
    ...(actions.length > 0 ? { actions } : {}),
  }
}

/**
 * Builds the JSON body a Teams outgoing-webhook handler returns as its HTTP
 * response. Teams posts it as the webhook's reply in the same thread when
 * the response arrives within 5 seconds; there is no other way to answer an
 * outgoing webhook without Microsoft Graph.
 *
 * @param text - The reply text (Teams renders basic Markdown).
 * @returns The reply activity to send with `Content-Type: application/json`.
 */
export function buildOutgoingWebhookReply(text: string): TeamsOutgoingWebhookReply {
  return { type: 'message', text }
}

/**
 * Classifies a thrown value into a stable `bond.failure` signature. Only the
 * class name and the vendor error code are reported — never messages, which
 * could carry request content.
 *
 * @param error - The thrown value.
 * @returns The failure name and optional class-stable detail.
 */
function failureClass(error: unknown): { name: string; detail?: string } {
  if (error instanceof TeamsApiError) {
    return { name: `TeamsHttp${error.status}`, ...(error.code ? { detail: error.code } : {}) }
  }
  if (isRecord(error) && error.errorKey === 'config.notConfigured') {
    return { name: 'TeamsNotConfigured' }
  }
  if (error instanceof Error) return { name: `Teams${error.name}` }
  return { name: 'TeamsError' }
}

/**
 * Lower-cases every header key so callers don't have to worry about casing
 * differences across HTTP frameworks.
 *
 * @param headers - Raw request headers.
 * @returns Headers map with lowercased keys.
 */
function normaliseHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value
  }
  return out
}

/**
 * Decodes a strictly-formed standard base64 string.
 *
 * @param value - The candidate base64 string.
 * @returns The decoded bytes, or `undefined` when the string is not valid base64.
 */
function decodeBase64(value: string): Buffer | undefined {
  if (value.length === 0 || value.length % 4 !== 0) return undefined
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined
  return Buffer.from(value, 'base64')
}

/**
 * Removes `<at>Name</at>` mention tags addressed to the webhook / bot itself
 * (the activity's `recipient`, or `mention` entities whose id is a `28:` bot
 * id) so `text` holds what the user actually wrote. Mentions of people stay.
 *
 * @param text - The activity text.
 * @param activity - The raw activity.
 * @returns The text without self-mentions, trimmed.
 */
function stripSelfMentions(text: string, activity: Record<string, unknown>): string {
  const names = new Set<string>()
  if (isRecord(activity.recipient)) {
    const recipientName = nonEmptyString(activity.recipient.name)
    if (recipientName) names.add(recipientName)
  }
  if (Array.isArray(activity.entities)) {
    for (const entity of activity.entities) {
      if (!isRecord(entity) || entity.type !== 'mention' || !isRecord(entity.mentioned)) continue
      const id = nonEmptyString(entity.mentioned.id)
      const name = nonEmptyString(entity.mentioned.name)
      if (id?.startsWith('28:') && name) names.add(name)
    }
  }
  let out = text
  for (const name of names) {
    out = out.split(`<at>${name}</at>`).join('')
  }
  return out.trim()
}

/**
 * Normalises the file / image attachments of an inbound activity. The
 * `text/html` rendering of the message body Teams always attaches is not a
 * file and is skipped.
 *
 * @param raw - The activity's `attachments` value.
 * @returns Normalised attachments with an https `url`.
 */
function inboundAttachments(raw: unknown): ChannelAttachment[] {
  if (!Array.isArray(raw)) return []
  const out: ChannelAttachment[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const url = nonEmptyString(item.contentUrl)
    const contentType = nonEmptyString(item.contentType)
    if (!url || !isHttpsUrl(url) || contentType === 'text/html') continue
    const attachment: ChannelAttachment = { url }
    if (contentType) attachment.contentType = contentType
    const filename = nonEmptyString(item.name)
    if (filename) attachment.filename = filename
    out.push(attachment)
  }
  return out
}

/**
 * Resolves the root message id of the thread an activity belongs to: the
 * `;messageid=` suffix of a channel `conversation.id`, then `replyToId`,
 * then the activity's own `id`.
 *
 * @param activity - The raw activity.
 * @returns The thread root message id, if any.
 */
function threadIdOf(activity: Record<string, unknown>): string | undefined {
  if (isRecord(activity.conversation)) {
    const conversationId = nonEmptyString(activity.conversation.id)
    const match = conversationId ? /;messageid=(\d+)/.exec(conversationId) : null
    if (match) return match[1]
  }
  return nonEmptyString(activity.replyToId) ?? nonEmptyString(activity.id)
}

/**
 * Creates a Microsoft Teams-backed {@link ChannelProvider}.
 *
 * Nothing is read at construction: the token, webhook URL, webhook secret
 * and base URL come from `config` or their environment variables on every
 * call, so secrets resolved after startup are honored.
 *
 * @param config - Provider configuration; every field falls back to its env var.
 * @returns A `ChannelProvider` ready to be bonded under name `'teams'`.
 */
export function createProvider(config: TeamsChannelConfig = {}): ChannelProvider {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS

  /**
   * Resolves the Graph bearer token for one request.
   *
   * @returns The token.
   * @throws {Error} When no token is configured or it contains whitespace.
   */
  async function resolveAccessToken(): Promise<string> {
    const source = config.accessToken ?? process.env.TEAMS_ACCESS_TOKEN
    const raw = typeof source === 'function' ? await source() : source
    const token = raw?.trim()
    if (!token) {
      throw configNotConfiguredError(
        'TEAMS_ACCESS_TOKEN',
        'Teams channel messages via Microsoft Graph',
      )
    }
    if (/\s/.test(token)) {
      // Checked here so fetch never echoes the token in an "invalid header value" error.
      throw new Error(
        'TEAMS_ACCESS_TOKEN contains whitespace or a line break — copy the bare token with no spaces or newlines.',
      )
    }
    return token
  }

  /**
   * Resolves the Workflows webhook URL for one request.
   *
   * @returns The validated https URL.
   * @throws {Error} When the URL is missing or not an https URL.
   */
  function resolveWebhookUrl(): string {
    const url = (config.webhookUrl ?? process.env.TEAMS_WEBHOOK_URL)?.trim()
    if (!url) {
      throw configNotConfiguredError('TEAMS_WEBHOOK_URL', 'Teams Workflows webhook messages')
    }
    if (!isHttpsUrl(url)) {
      // The URL is never echoed: it embeds the workflow's signature.
      throw new Error(
        'TEAMS_WEBHOOK_URL is not an https URL — copy the full HTTP POST URL from the Teams Workflows ' +
          '"Post to a channel when a webhook request is received" flow.',
      )
    }
    return url
  }

  /**
   * Resolves the Graph base URL without a trailing slash.
   *
   * @returns The base URL.
   */
  function resolveBaseUrl(): string {
    return (config.baseUrl || process.env.TEAMS_BASE_URL || TEAMS_DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    )
  }

  /**
   * POSTs a JSON body and returns the response text, throwing
   * {@link TeamsApiError} on a non-2xx status.
   *
   * @param url - Target URL.
   * @param headers - Extra request headers.
   * @param body - JSON-serialisable request body.
   * @returns The response and its text.
   * @throws {TeamsApiError} On a non-2xx response.
   */
  async function postJson(
    url: string,
    headers: Record<string, string>,
    body: unknown,
  ): Promise<{ response: Response; text: string }> {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new TeamsApiError(
        response.status,
        toErrorBody(parseJson(text)),
        text,
        retryAfterOf(response),
      )
    }
    return { response, text }
  }

  /**
   * Posts a card through the Workflows webhook.
   *
   * @param card - The card to post.
   * @returns The send result (`messageId` is the workflow run id).
   */
  async function sendViaWebhook(card: AdaptiveCard): Promise<SendResult> {
    const url = resolveWebhookUrl()
    const payload: TeamsWorkflowPayload = {
      type: 'message',
      attachments: [{ contentType: ADAPTIVE_CARD_CONTENT_TYPE, contentUrl: null, content: card }],
    }
    const { response } = await postJson(url, {}, payload)
    return {
      messageId: response.headers.get('x-ms-workflow-run-id') || randomUUID(),
      deliveredAt: new Date(),
    }
  }

  /**
   * Posts a `chatMessage` to a team channel (or a thread reply) via Graph.
   *
   * @param route - The parsed Graph route.
   * @param message - The outbound message.
   * @param card - The card to attach when the message has rich parts.
   * @returns The send result with Graph's message id.
   * @throws {TeamsApiError} When Graph rejects the request or returns no id.
   */
  async function sendViaGraph(
    route: { teamId: string; channelId: string },
    message: OutboundMessage,
    card: AdaptiveCard | undefined,
  ): Promise<SendResult> {
    const token = await resolveAccessToken()
    let path = `/teams/${encodeURIComponent(route.teamId)}/channels/${encodeURIComponent(route.channelId)}/messages`
    if (message.thread_id) {
      path += `/${encodeURIComponent(message.thread_id)}/replies`
    }

    let request: TeamsGraphMessageRequest
    if (card) {
      const attachmentId = randomUUID()
      request = {
        body: { contentType: 'html', content: `<attachment id="${attachmentId}"></attachment>` },
        attachments: [
          {
            id: attachmentId,
            contentType: ADAPTIVE_CARD_CONTENT_TYPE,
            contentUrl: null,
            content: JSON.stringify(card),
          },
        ],
      }
    } else {
      request = { body: { contentType: 'text', content: message.text ?? '' } }
    }

    const { response, text } = await postJson(
      `${resolveBaseUrl()}${path}`,
      { Authorization: `Bearer ${token}` },
      request,
    )
    const parsed = parseJson(text)
    const id = isRecord(parsed) ? nonEmptyString(parsed.id) : undefined
    if (!id) {
      throw new TeamsApiError(
        response.status,
        { code: 'invalid_response', message: 'Graph response carried no message id' },
        text,
      )
    }
    const created = isRecord(parsed) ? nonEmptyString(parsed.createdDateTime) : undefined
    const createdMs = created ? Date.parse(created) : Number.NaN
    return {
      messageId: id,
      deliveredAt: Number.isFinite(createdMs) ? new Date(createdMs) : new Date(),
    }
  }

  const teams: ChannelProvider = {
    name: 'teams',

    async sendMessage(to: ChannelRecipient, message: OutboundMessage): Promise<SendResult> {
      const route = parseRecipient(to)
      const card = buildAdaptiveCard(message)
      if (!card) {
        throw new TypeError(
          'Teams message has nothing to send: set text, an https attachment url, or (kind "rich") an https button value.',
        )
      }
      // Graph posts a text-only message as a plain `text` body; anything with
      // attachments or link buttons goes as the card.
      const extras = renderExtras(message)
      const graphCard = extras.elements.length > 0 || extras.actions.length > 0 ? card : undefined

      try {
        return route.kind === 'webhook'
          ? await sendViaWebhook(card)
          : await sendViaGraph(route, message, graphCard)
      } catch (error) {
        const { name, detail } = failureClass(error)
        trackBondFailure({
          bond: BOND_ID,
          operation: route.kind === 'webhook' ? 'sendMessage.webhook' : 'sendMessage.graph',
          error: { name },
          ...(detail ? { detail } : {}),
        })
        throw error
      }
    },

    verifyWebhookSignature(headers: Record<string, string>, body: string | Uint8Array): boolean {
      const secret = (config.webhookSecret ?? process.env.TEAMS_WEBHOOK_SECRET)?.trim()
      if (!secret) return false
      const key = decodeBase64(secret)
      if (!key || key.length === 0) return false

      const authorization = normaliseHeaders(headers).authorization?.trim()
      if (!authorization) return false
      // 32-byte HMAC-SHA256 digest → 44 base64 characters ending in one '='.
      const match = /^HMAC\s+([A-Za-z0-9+/]{43}=)$/i.exec(authorization)
      if (!match) return false

      const provided = Buffer.from(match[1], 'base64')
      const expected = createHmac('sha256', key).update(body).digest()
      return provided.length === expected.length && timingSafeEqual(provided, expected)
    },

    parseInbound(payload: unknown): InboundMessage {
      let activity: unknown = payload
      if (typeof payload === 'string') {
        try {
          activity = JSON.parse(payload)
        } catch (error) {
          throw new Error('Teams parseInbound: payload string is not valid JSON', { cause: error })
        }
      }
      if (!isRecord(activity)) {
        throw new Error('Teams parseInbound: payload is not an object')
      }
      if (activity.type !== 'message') {
        throw new Error(
          `Teams parseInbound: unsupported activity type ${JSON.stringify(activity.type ?? null).slice(0, 40)}`,
        )
      }

      const sender = isRecord(activity.from) ? activity.from : undefined
      const from = nonEmptyString(sender?.aadObjectId) ?? nonEmptyString(sender?.id)
      if (!from) {
        throw new Error('Teams parseInbound: activity has no sender (from.id)')
      }

      const timestamp = nonEmptyString(activity.timestamp)
      const receivedMs = timestamp ? Date.parse(timestamp) : Number.NaN
      const inbound: InboundMessage = {
        from,
        channel: 'teams',
        payload,
        receivedAt: Number.isFinite(receivedMs) ? new Date(receivedMs) : new Date(),
      }

      if (typeof activity.text === 'string') {
        inbound.text = stripSelfMentions(activity.text, activity)
      }
      const attachments = inboundAttachments(activity.attachments)
      if (attachments.length > 0) inbound.attachments = attachments
      const threadId = threadIdOf(activity)
      if (threadId) inbound.thread_id = threadId
      return inbound
    },

    listSupportedFeatures(): ChannelFeatures {
      return {
        text: true,
        buttons: false,
        attachments: true,
        threads: true,
        signedWebhooks: true,
      }
    },
  }

  return teams
}

/**
 * Default Microsoft Teams channel provider. It reads `TEAMS_ACCESS_TOKEN`,
 * `TEAMS_WEBHOOK_URL`, `TEAMS_WEBHOOK_SECRET` and `TEAMS_BASE_URL` on every
 * call, so it is safe to import before `.env` / secrets are loaded. Bond it
 * with `setProvider('teams', provider)`.
 */
export const provider: ChannelProvider = createProvider()
