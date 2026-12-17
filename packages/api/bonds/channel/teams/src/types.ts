/**
 * Type definitions for the Microsoft Teams channel provider.
 *
 * @module
 */

/**
 * Returns a Microsoft Graph access token for the next request. Called once
 * per Graph send, so it may refresh an expiring delegated token (an OAuth
 * refresh-token flow, MSAL's `acquireTokenSilent`, a token cache).
 *
 * @returns The bearer token, or a promise of it.
 */
export type TeamsAccessTokenProvider = () => string | Promise<string>

/**
 * Configuration for the Microsoft Teams channel provider.
 *
 * Every field is optional and falls back to its environment variable, which
 * is read on EVERY call (never at import or construction time) so secrets
 * resolved into `process.env` after startup are picked up.
 */
export interface TeamsChannelConfig {
  /**
   * Microsoft Graph bearer token (or a function returning one) used for
   * `"<teamId>/<channelId>"` recipients. Defaults to
   * `process.env.TEAMS_ACCESS_TOKEN`. Pass a function in production:
   * delegated Graph tokens expire after roughly an hour.
   */
  accessToken?: string | TeamsAccessTokenProvider

  /**
   * Power Automate Workflows "Post to a channel when a webhook request is
   * received" URL used for the `"webhook"` recipient. Defaults to
   * `process.env.TEAMS_WEBHOOK_URL`. Must be `https`.
   */
  webhookUrl?: string

  /**
   * Base64 security token of a Teams outgoing webhook, used by
   * `verifyWebhookSignature`. Defaults to `process.env.TEAMS_WEBHOOK_SECRET`.
   */
  webhookSecret?: string

  /**
   * Microsoft Graph base URL including the version segment. Defaults to
   * `process.env.TEAMS_BASE_URL`, then `https://graph.microsoft.com/v1.0`.
   */
  baseUrl?: string

  /**
   * Per-request timeout in milliseconds. Defaults to 10000.
   */
  timeoutMs?: number
}

/**
 * Microsoft Graph / Power Automate JSON error body
 * (`{ "error": { "code": "...", "message": "..." } }`), flattened.
 */
export interface TeamsErrorBody {
  /** Machine-readable error code (`Forbidden`, `InvalidAuthenticationToken`, `TriggerInputSchemaMismatch`, …). */
  code?: string
  /** Human-readable error message. */
  message?: string
}

/**
 * Adaptive Card `TextBlock` element.
 */
export interface AdaptiveCardTextBlock {
  /** Element type discriminator. */
  type: 'TextBlock'
  /** Text content (Adaptive Cards render a small Markdown subset). */
  text: string
  /** Whether the text wraps instead of being truncated to one line. */
  wrap: boolean
  /** Optional emphasis. */
  weight?: 'Bolder'
  /** Optional muted styling (used for captions). */
  isSubtle?: boolean
}

/**
 * Adaptive Card `Image` element.
 */
export interface AdaptiveCardImage {
  /** Element type discriminator. */
  type: 'Image'
  /** Public https URL of the image. */
  url: string
  /** Accessible alternative text. */
  altText?: string
}

/**
 * Adaptive Card body element emitted by this provider.
 */
export type AdaptiveCardElement = AdaptiveCardTextBlock | AdaptiveCardImage

/**
 * Adaptive Card `Action.OpenUrl` action — the only action that works on a
 * card posted without a bot behind it.
 */
export interface AdaptiveCardOpenUrlAction {
  /** Action type discriminator. */
  type: 'Action.OpenUrl'
  /** Button label. */
  title: string
  /** Absolute https URL opened on click. */
  url: string
}

/**
 * Adaptive Card document posted by this provider.
 */
export interface AdaptiveCard {
  /** Schema URL. */
  $schema: 'http://adaptivecards.io/schemas/adaptive-card.json'
  /** Card type discriminator. */
  type: 'AdaptiveCard'
  /** Adaptive Card schema version. */
  version: '1.4'
  /** Body elements, top to bottom. */
  body: AdaptiveCardElement[]
  /** Optional buttons rendered under the body. */
  actions?: AdaptiveCardOpenUrlAction[]
}

/**
 * Card attachment inside a Power Automate Workflows webhook payload. The
 * card is embedded as an object.
 */
export interface TeamsWorkflowCardAttachment {
  /** Attachment content type. */
  contentType: 'application/vnd.microsoft.card.adaptive'
  /** Always `null` for an inline card. */
  contentUrl: null
  /** The Adaptive Card. */
  content: AdaptiveCard
}

/**
 * Request body POSTed to a Power Automate Workflows webhook URL.
 */
export interface TeamsWorkflowPayload {
  /** Activity type. */
  type: 'message'
  /** Card attachments the workflow posts to the channel. */
  attachments: TeamsWorkflowCardAttachment[]
}

/**
 * Card attachment inside a Microsoft Graph `chatMessage`. Graph expects the
 * card as a JSON STRING, referenced from the HTML body by `id`.
 */
export interface TeamsGraphCardAttachment {
  /** Attachment id referenced as `<attachment id="…"></attachment>` in the body. */
  id: string
  /** Attachment content type. */
  contentType: 'application/vnd.microsoft.card.adaptive'
  /** Always `null` for an inline card. */
  contentUrl: null
  /** The Adaptive Card, serialized with `JSON.stringify`. */
  content: string
}

/**
 * Request body for Microsoft Graph
 * `POST /teams/{teamId}/channels/{channelId}/messages` (and `/replies`).
 */
export interface TeamsGraphMessageRequest {
  /** Message body. */
  body: {
    /** `text` for plain messages, `html` when the body references a card. */
    contentType: 'text' | 'html'
    /** Body content. */
    content: string
  }
  /** Card attachments referenced from the body. */
  attachments?: TeamsGraphCardAttachment[]
}

/**
 * Synchronous reply body for a Teams outgoing webhook request. Teams posts
 * it as the webhook's reply in the same thread when it is returned as the
 * HTTP response within 5 seconds.
 */
export interface TeamsOutgoingWebhookReply {
  /** Activity type. */
  type: 'message'
  /** Reply text (Teams renders basic Markdown). */
  text: string
}

/**
 * Environment variables consumed by the Microsoft Teams channel provider.
 */
export interface ProcessEnv {
  /**
   * Microsoft Graph delegated access token with `ChannelMessage.Send`.
   * Required for `"<teamId>/<channelId>"` recipients unless a token
   * function is configured.
   */
  TEAMS_ACCESS_TOKEN?: string

  /**
   * Power Automate Workflows webhook URL. Required for the `"webhook"`
   * recipient.
   */
  TEAMS_WEBHOOK_URL?: string

  /**
   * Base64 outgoing-webhook security token. Required for
   * `verifyWebhookSignature`.
   */
  TEAMS_WEBHOOK_SECRET?: string

  /**
   * Microsoft Graph base URL override (national clouds, proxies).
   */
  TEAMS_BASE_URL?: string
}
