/**
 * Type definitions for the Novu notifications provider.
 * @module
 */

import type {
  Notification,
  NotificationResult,
  NotificationsProvider,
} from '@molecule/api-notifications'

/**
 * A subscriber as sent to Novu — the person (or ops inbox) a workflow notifies.
 * Only `subscriberId` is required; Novu stores the rest on the subscriber.
 */
export interface NovuSubscriberInput {
  /** Your stable ID for this subscriber (usually your user ID). */
  subscriberId: string
  /** Email address, used by email steps. */
  email?: string
  /** First name. */
  firstName?: string
  /** Last name. */
  lastName?: string
  /** Phone number in E.164 format, used by SMS steps. */
  phone?: string
  /** Avatar image URL. */
  avatar?: string
  /** Locale such as `en-US`, used to pick translated content. */
  locale?: string
  /** Custom data available to workflow templates as `subscriber.data`. */
  data?: Record<string, unknown>
}

/**
 * Fields that can change on an existing subscriber (everything but its ID).
 */
export type NovuSubscriberUpdate = Omit<NovuSubscriberInput, 'subscriberId'>

/**
 * A topic recipient: notifies every subscriber added to the topic.
 */
export interface NovuTopicRecipient {
  /** Always `'Topic'`. */
  type: 'Topic'
  /** The topic key created in Novu. */
  topicKey: string
}

/**
 * One recipient of a workflow trigger: a subscriber ID, a subscriber object
 * (created or updated in Novu on the fly), or a topic.
 */
export type NovuRecipient = string | NovuSubscriberInput | NovuTopicRecipient

/**
 * A tenant reference for multi-tenant workflows: its identifier, or the
 * identifier plus details Novu stores on the tenant.
 */
export type NovuTenant =
  string | { identifier: string; name?: string; data?: Record<string, unknown> }

/**
 * A request to trigger one Novu workflow.
 */
export interface NovuTriggerRequest {
  /** The workflow identifier (Novu calls it the trigger `name`). */
  workflowId: string
  /** One recipient or several. */
  to: NovuRecipient | NovuRecipient[]
  /** Variables for the workflow's templates (`{{payload.*}}`). */
  payload?: Record<string, unknown>
  /** Per-channel or per-step overrides, passed through to Novu unchanged. */
  overrides?: Record<string, unknown>
  /** Your idempotency key; Novu generates one when omitted. Needed to cancel a trigger. */
  transactionId?: string
  /** The user who caused the notification, shown as the actor in in-app messages. */
  actor?: string | NovuSubscriberInput
  /** The tenant this trigger runs for. */
  tenant?: NovuTenant
}

/**
 * Novu's processing status for one trigger. Only `'processed'` means the
 * workflow will run; every other value means nothing will be delivered.
 */
export type NovuTriggerStatus =
  | 'processed'
  | 'error'
  | 'trigger_not_active'
  | 'no_workflow_active_steps_defined'
  | 'no_workflow_steps_defined'
  | 'subscriber_id_missing'
  | 'no_tenant_found'
  | 'invalid_recipients'
  | (string & {})

/**
 * Novu's answer to one trigger.
 */
export interface NovuTriggerResult {
  /** Whether Novu accepted the request. */
  acknowledged: boolean
  /** Processing status; anything but `'processed'` means no delivery. */
  status: NovuTriggerStatus
  /** The transaction ID of this trigger (yours, or one Novu generated). */
  transactionId: string | undefined
  /** Error messages Novu attached to the trigger, if any. */
  errors: string[]
}

/**
 * A subscriber as stored in Novu.
 */
export interface NovuSubscriber {
  /** Novu's internal ID. */
  id: string
  /** Your ID for this subscriber. */
  subscriberId: string
  /** Email address. */
  email?: string
  /** First name. */
  firstName?: string
  /** Last name. */
  lastName?: string
  /** Phone number. */
  phone?: string
  /** Avatar image URL. */
  avatar?: string
  /** Locale. */
  locale?: string
  /** Custom data. */
  data?: Record<string, unknown>
  /** ISO 8601 creation time. */
  createdAt?: string
  /** ISO 8601 last update time. */
  updatedAt?: string
}

/**
 * One in-app notification (a Novu feed message) for a subscriber.
 */
export interface NovuInAppNotification {
  /** Novu's message ID — pass it to `markNotifications()`. */
  id: string
  /** Rendered message content. */
  content: string
  /** Whether the subscriber has read it. */
  read: boolean
  /** Whether the subscriber has seen it. */
  seen: boolean
  /** ISO 8601 creation time. */
  createdAt: string | undefined
  /** The transaction ID of the trigger that created it. */
  transactionId: string | undefined
  /** The workflow identifier that created it. */
  workflowId: string | undefined
  /** The trigger payload the message was rendered from. */
  payload: Record<string, unknown>
}

/**
 * One page of a Novu list. Pages are zero-based.
 */
export interface NovuPage<T> {
  /** The items on this page. */
  data: T[]
  /** Zero-based page number. */
  page: number
  /** Page size Novu applied. */
  pageSize: number
  /** Total item count, when Novu reported it. */
  totalCount: number | undefined
  /** Whether another page follows. */
  hasMore: boolean
}

/**
 * Paging options for list calls. Pages are zero-based.
 */
export interface NovuPageOptions {
  /** Zero-based page number. Defaults to Novu's default (0). */
  page?: number
  /** Items per page. Defaults to Novu's default (10); Novu caps it at 100. */
  limit?: number
}

/**
 * Filters for a subscriber's in-app notification feed.
 */
export interface NovuFeedOptions extends NovuPageOptions {
  /** Only read (`true`) or unread (`false`) messages. */
  read?: boolean
  /** Only seen (`true`) or unseen (`false`) messages. */
  seen?: boolean
  /** Only messages of this in-app feed. */
  feedIdentifier?: string
}

/**
 * A state to set on in-app notifications.
 */
export type NovuMarkAs = 'read' | 'seen' | 'unread' | 'unseen'

/**
 * Novu routing options for `send()`, read from `notification.metadata.novu`.
 * Each falls back to the provider config, then the environment.
 */
export interface NovuSendOptions {
  /** Workflow to trigger. Falls back to `config.workflowId`, then `NOVU_WORKFLOW_ID`. */
  workflowId?: string
  /** Recipient(s). Falls back to `config.to`, then `NOVU_SUBSCRIBER_ID`. */
  to?: NovuRecipient | NovuRecipient[]
  /** Extra template variables merged into the payload (`subject` and `body` always win). */
  payload?: Record<string, unknown>
  /** Overrides passed through to Novu. */
  overrides?: Record<string, unknown>
  /** Idempotency key for this send. */
  transactionId?: string
}

/**
 * The parsed body of a Novu error response.
 */
export interface NovuErrorBody {
  /** The status code Novu echoed in the body, if any. */
  statusCode: number | undefined
  /** Novu's error messages (validation errors arrive as several). */
  messages: string[]
  /** Novu's short error label (such as `Bad Request`), when present. */
  error: string | undefined
}

/**
 * Configuration for the Novu notifications provider. Every field is
 * optional and read on each call, so values resolved into `process.env`
 * after startup are honored.
 */
export interface NovuConfig {
  /** Novu API key. Defaults to `NOVU_API_KEY`. */
  apiKey?: string
  /** API origin (`/v1` is appended). Defaults to `NOVU_BASE_URL`, then Novu Cloud US. */
  baseUrl?: string
  /** Default workflow for `send()`. Defaults to `NOVU_WORKFLOW_ID`. */
  workflowId?: string
  /** Default recipient(s) for `send()`. Defaults to `NOVU_SUBSCRIBER_ID`. */
  to?: NovuRecipient | NovuRecipient[]
  /** Request timeout in milliseconds. Defaults to 10000. */
  timeoutMs?: number
}

/**
 * The result of `send()`: the core result plus Novu's transaction ID.
 */
export interface NovuNotificationResult extends NotificationResult {
  /** Transaction ID of the trigger, when Novu accepted it. */
  transactionId?: string
}

/**
 * The Novu notifications provider: the core `send()` channel plus Novu
 * workflow, subscriber and in-app feed operations.
 */
export interface NovuNotificationsProvider extends NotificationsProvider {
  /** Always `'novu'`. */
  readonly name: 'novu'

  /**
   * Triggers a workflow with `{ subject, body }` as payload. Never throws.
   *
   * @param notification - The notification; `metadata.novu` holds {@link NovuSendOptions}.
   * @returns `{ success: true, transactionId }`, or `{ success: false, error }`.
   */
  send(notification: Notification): Promise<NovuNotificationResult>

  /**
   * Triggers one workflow.
   *
   * @param request - Workflow, recipient(s) and payload.
   * @returns Novu's result; only resolves when the status is `'processed'`.
   */
  trigger(request: NovuTriggerRequest): Promise<NovuTriggerResult>

  /**
   * Triggers up to 100 workflows in one request.
   *
   * @param requests - The triggers (1 to 100).
   * @returns One result per trigger, in order. Check each `status`.
   */
  bulkTrigger(requests: NovuTriggerRequest[]): Promise<NovuTriggerResult[]>

  /**
   * Cancels pending (delayed or digested) steps of a trigger.
   *
   * @param transactionId - The trigger's transaction ID.
   * @returns Whether Novu cancelled anything.
   */
  cancelTrigger(transactionId: string): Promise<boolean>

  /**
   * Creates a subscriber, or updates it when the ID already exists.
   *
   * @param subscriber - The subscriber.
   * @returns The stored subscriber.
   */
  identifySubscriber(subscriber: NovuSubscriberInput): Promise<NovuSubscriber>

  /**
   * Reads one subscriber.
   *
   * @param subscriberId - Your subscriber ID.
   * @returns The subscriber, or `null` when Novu has none with that ID.
   */
  getSubscriber(subscriberId: string): Promise<NovuSubscriber | null>

  /**
   * Updates an existing subscriber.
   *
   * @param subscriberId - Your subscriber ID.
   * @param update - The fields to change.
   * @returns The updated subscriber.
   */
  updateSubscriber(subscriberId: string, update: NovuSubscriberUpdate): Promise<NovuSubscriber>

  /**
   * Deletes a subscriber.
   *
   * @param subscriberId - Your subscriber ID.
   * @returns Resolves once Novu deleted it.
   */
  deleteSubscriber(subscriberId: string): Promise<void>

  /**
   * Lists subscribers.
   *
   * @param options - Paging.
   * @returns One page of subscribers.
   */
  listSubscribers(options?: NovuPageOptions): Promise<NovuPage<NovuSubscriber>>

  /**
   * Lists a subscriber's in-app notifications, newest first.
   *
   * @param subscriberId - Your subscriber ID.
   * @param options - Paging and read/seen filters.
   * @returns One page of notifications.
   */
  listNotifications(
    subscriberId: string,
    options?: NovuFeedOptions,
  ): Promise<NovuPage<NovuInAppNotification>>

  /**
   * Counts a subscriber's unseen in-app notifications.
   *
   * @param subscriberId - Your subscriber ID.
   * @returns The unseen count.
   */
  getUnseenCount(subscriberId: string): Promise<number>

  /**
   * Marks specific in-app notifications read, seen, unread or unseen.
   *
   * @param subscriberId - Your subscriber ID.
   * @param messageIds - One or more notification IDs.
   * @param markAs - The state to set.
   * @returns The updated notifications.
   */
  markNotifications(
    subscriberId: string,
    messageIds: string | string[],
    markAs: NovuMarkAs,
  ): Promise<NovuInAppNotification[]>

  /**
   * Marks all of a subscriber's in-app notifications.
   *
   * @param subscriberId - Your subscriber ID.
   * @param markAs - The state to set.
   * @param feedIdentifier - Only this in-app feed (or feeds).
   * @returns How many notifications changed.
   */
  markAllNotifications(
    subscriberId: string,
    markAs: NovuMarkAs,
    feedIdentifier?: string | string[],
  ): Promise<number>
}

/**
 * Environment variables consumed by the Novu notifications provider.
 */
export interface ProcessEnv {
  /** Novu API key (required). */
  NOVU_API_KEY: string
  /** API origin override for the EU region or self-hosting. */
  NOVU_BASE_URL?: string
  /** Default workflow for `send()`. */
  NOVU_WORKFLOW_ID?: string
  /** Default subscriber for `send()`. */
  NOVU_SUBSCRIBER_ID?: string
}
