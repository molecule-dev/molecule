/**
 * Novu notifications provider.
 *
 * `send()` triggers a Novu workflow with the notification as payload; the
 * other methods wrap Novu's workflow, subscriber and in-app feed endpoints.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { Notification } from '@molecule/api-notifications'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { NovuResponseError, NovuTriggerError } from './errors.js'
import {
  dataOf,
  isRecipients,
  isRecord,
  toList,
  toNotification,
  toPage,
  toSubscriber,
  toTriggerResult,
} from './normalize.js'
import { novuRequest, novuRequestOrNull, trackNovuFailure } from './transport.js'
import type {
  NovuConfig,
  NovuMarkAs,
  NovuNotificationResult,
  NovuNotificationsProvider,
  NovuRecipient,
  NovuSendOptions,
  NovuTriggerRequest,
  NovuTriggerResult,
} from './types.js'

/** The most triggers Novu accepts in one `bulkTrigger()` request. */
export const NOVU_MAX_BULK_TRIGGERS = 100

/** The states `markNotifications()` / `markAllNotifications()` accept. */
const MARK_AS_VALUES: readonly string[] = ['read', 'seen', 'unread', 'unseen']

/** The shape Novu requires for a recipient, quoted in validation errors. */
const RECIPIENT_SHAPE =
  'a subscriber ID, a subscriber object with a subscriberId, a { type: "Topic", topicKey } topic, or a non-empty list of them'

/** A trigger as Novu receives it (`name` is the workflow identifier). */
interface WireTrigger {
  name: string
  to: NovuRecipient | NovuRecipient[]
  payload: Record<string, unknown>
  overrides?: Record<string, unknown>
  transactionId?: string
  actor?: NovuTriggerRequest['actor']
  tenant?: NovuTriggerRequest['tenant']
}

/**
 * Returns a thrown value's message.
 * @param error - The thrown value.
 * @returns Its message, or its string form.
 */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Checks a required ID argument before any request is made.
 * @param value - The argument.
 * @param label - Its name, for the error message.
 * @returns The ID.
 */
const requireId = (value: unknown, label: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`)
  }
  return value
}

/**
 * Builds the URL path of one subscriber.
 * @param subscriberId - Your subscriber ID.
 * @returns `/subscribers/<encoded id>`.
 */
const subscriberPath = (subscriberId: string): string =>
  `/subscribers/${encodeURIComponent(requireId(subscriberId, 'subscriberId'))}`

/**
 * Checks a `markAs` argument (JavaScript callers can pass anything).
 * @param markAs - The requested state.
 * @returns The state.
 */
const requireMarkAs = (markAs: NovuMarkAs): NovuMarkAs => {
  if (!MARK_AS_VALUES.includes(markAs)) {
    throw new TypeError(`markAs must be one of ${MARK_AS_VALUES.join(', ')}`)
  }
  return markAs
}

/**
 * Validates a trigger request and converts it to Novu's wire shape.
 * @param request - The trigger request.
 * @returns The wire body.
 */
const toWireTrigger = (request: NovuTriggerRequest): WireTrigger => {
  const name = requireId(request.workflowId, 'workflowId')
  if (!isRecipients(request.to)) throw new TypeError(`to must be ${RECIPIENT_SHAPE}`)
  return {
    name,
    to: request.to,
    payload: request.payload ?? {},
    overrides: request.overrides,
    transactionId: request.transactionId,
    actor: request.actor,
    tenant: request.tenant,
  }
}

/**
 * Reads an optional non-empty string option.
 * @param value - The raw option.
 * @param label - Its name, for the error message.
 * @returns The string, or `undefined` when unset.
 */
const optionalId = (value: unknown, label: string): string | undefined =>
  value === undefined ? undefined : requireId(value, label)

/**
 * Reads an optional object option.
 * @param value - The raw option.
 * @param label - Its name, for the error message.
 * @returns The object, or `undefined` when unset.
 */
const optionalRecord = (value: unknown, label: string): Record<string, unknown> | undefined => {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new TypeError(`${label} must be an object`)
  return value
}

/**
 * Reads optional recipients.
 * @param value - The raw option.
 * @param label - Its name, for the error message.
 * @returns The recipients, or `undefined` when unset.
 */
const optionalRecipients = (
  value: unknown,
  label: string,
): NovuRecipient | NovuRecipient[] | undefined => {
  if (value === undefined) return undefined
  if (!isRecipients(value)) throw new TypeError(`${label} must be ${RECIPIENT_SHAPE}`)
  return value
}

/**
 * Reads `notification.metadata.novu`. A present-but-malformed option is an
 * error rather than a silent fall back to the default recipient, which could
 * notify the wrong person.
 * @param metadata - The notification's metadata.
 * @returns The Novu send options.
 */
const readSendOptions = (metadata: Record<string, unknown> | undefined): NovuSendOptions => {
  const raw = optionalRecord(metadata?.novu, 'metadata.novu')
  if (!raw) return {}
  return {
    workflowId: optionalId(raw.workflowId, 'metadata.novu.workflowId'),
    to: optionalRecipients(raw.to, 'metadata.novu.to'),
    payload: optionalRecord(raw.payload, 'metadata.novu.payload'),
    overrides: optionalRecord(raw.overrides, 'metadata.novu.overrides'),
    transactionId: optionalId(raw.transactionId, 'metadata.novu.transactionId'),
  }
}

/**
 * Resolves the trigger `send()` makes: `metadata.novu`, then the provider
 * config, then `NOVU_WORKFLOW_ID` / `NOVU_SUBSCRIBER_ID` (read per call).
 * @param notification - The notification.
 * @param config - Optional provider config.
 * @returns The trigger request.
 */
const resolveSendRequest = (
  notification: Notification,
  config: NovuConfig | undefined,
): NovuTriggerRequest => {
  const options = readSendOptions(notification.metadata)
  const workflowId = options.workflowId || config?.workflowId || process.env.NOVU_WORKFLOW_ID
  if (!workflowId) {
    throw configNotConfiguredError('NOVU_WORKFLOW_ID', 'send() without metadata.novu.workflowId')
  }
  requireId(workflowId, 'workflowId')
  const to =
    options.to ?? optionalRecipients(config?.to, 'config.to') ?? process.env.NOVU_SUBSCRIBER_ID
  if (!to) {
    throw configNotConfiguredError('NOVU_SUBSCRIBER_ID', 'send() without metadata.novu.to')
  }
  return {
    workflowId,
    to,
    // `subject` and `body` go last so extra payload keys can never replace them.
    payload: { ...options.payload, subject: notification.subject, body: notification.body },
    overrides: options.overrides,
    transactionId: options.transactionId,
  }
}

/**
 * Creates a Novu notifications provider. Nothing is read up front: the API
 * key, base URL, default workflow and default recipient resolve on every
 * call (config first, then the environment).
 *
 * @param config - Optional configuration.
 * @returns A provider that delivers through Novu workflows.
 */
export const createProvider = (config?: NovuConfig): NovuNotificationsProvider => {
  /**
   * Fails a call whose 2xx body was malformed, after reporting it.
   * @param operation - The provider operation.
   * @param status - HTTP status of the response.
   * @param expected - What the operation expected.
   * @throws {NovuResponseError} Always.
   */
  const unexpected = (operation: string, status: number, expected: string): never => {
    const error = new NovuResponseError(operation, status, expected)
    trackNovuFailure(operation, error)
    throw error
  }

  /**
   * Reports and throws when Novu did not process a trigger.
   * @param operation - The provider operation.
   * @param workflowId - The triggered workflow.
   * @param result - Novu's result.
   * @param rethrow - Whether to throw after reporting.
   */
  const reportUnprocessed = (
    operation: string,
    workflowId: string,
    result: NovuTriggerResult,
    rethrow: boolean,
  ): void => {
    if (result.status === 'processed') return
    const error = new NovuTriggerError(
      workflowId,
      result.status,
      result.transactionId,
      result.errors,
    )
    trackNovuFailure(operation, error)
    if (rethrow) throw error
  }

  /**
   * Triggers one workflow and insists Novu processed it.
   * @param request - The trigger request.
   * @param operation - The provider operation reported on failure.
   * @returns Novu's result.
   */
  const triggerOne = async (
    request: NovuTriggerRequest,
    operation: string,
  ): Promise<NovuTriggerResult> => {
    const body = toWireTrigger(request)
    const response = await novuRequest(
      { operation, method: 'POST', path: '/events/trigger', body },
      config,
    )
    const result = toTriggerResult(dataOf(response.body))
    reportUnprocessed(operation, body.name, result, true)
    return result
  }

  return {
    name: 'novu',

    async send(notification: Notification): Promise<NovuNotificationResult> {
      let request: NovuTriggerRequest
      try {
        request = resolveSendRequest(notification, config)
      } catch (error) {
        // `send()` fails open like every notifications channel, so this
        // swallowed failure is reported here or nobody would ever see it.
        trackNovuFailure(
          'send',
          error,
          error instanceof TypeError ? 'NovuInvalidNotification' : undefined,
        )
        return { success: false, error: messageOf(error) }
      }
      try {
        const result = await triggerOne(request, 'send')
        return { success: true, transactionId: result.transactionId }
      } catch (error) {
        // Already reported by the transport or triggerOne.
        return { success: false, error: messageOf(error) }
      }
    },

    async trigger(request) {
      return triggerOne(request, 'trigger')
    },

    async bulkTrigger(requests) {
      if (!Array.isArray(requests) || requests.length === 0) {
        throw new TypeError('bulkTrigger needs at least one trigger')
      }
      if (requests.length > NOVU_MAX_BULK_TRIGGERS) {
        throw new RangeError(
          `bulkTrigger accepts at most ${NOVU_MAX_BULK_TRIGGERS} triggers per call (got ${requests.length}); split them into batches`,
        )
      }
      const events = requests.map(toWireTrigger)
      const response = await novuRequest(
        {
          operation: 'bulkTrigger',
          method: 'POST',
          path: '/events/trigger/bulk',
          body: { events },
        },
        config,
      )
      const results = toList(dataOf(response.body), toTriggerResult)
      if (results === null || results.length !== events.length) {
        return unexpected(
          'bulkTrigger',
          response.status,
          `one result per trigger (${events.length})`,
        )
      }
      for (let index = 0; index < results.length; index++) {
        reportUnprocessed('bulkTrigger', events[index].name, results[index], false)
      }
      return results
    },

    async cancelTrigger(transactionId) {
      const response = await novuRequest(
        {
          operation: 'cancelTrigger',
          method: 'DELETE',
          path: `/events/trigger/${encodeURIComponent(requireId(transactionId, 'transactionId'))}`,
        },
        config,
      )
      return dataOf(response.body) === true
    },

    async identifySubscriber(subscriber) {
      if (!isRecord(subscriber)) throw new TypeError('subscriber must be an object')
      requireId(subscriber.subscriberId, 'subscriberId')
      const response = await novuRequest(
        { operation: 'identifySubscriber', method: 'POST', path: '/subscribers', body: subscriber },
        config,
      )
      return (
        toSubscriber(dataOf(response.body)) ??
        unexpected('identifySubscriber', response.status, 'a subscriber')
      )
    },

    async getSubscriber(subscriberId) {
      const response = await novuRequestOrNull(
        { operation: 'getSubscriber', method: 'GET', path: subscriberPath(subscriberId) },
        config,
      )
      if (response === null) return null
      return (
        toSubscriber(dataOf(response.body)) ??
        unexpected('getSubscriber', response.status, 'a subscriber')
      )
    },

    async updateSubscriber(subscriberId, update) {
      const path = subscriberPath(subscriberId)
      if (!isRecord(update)) throw new TypeError('update must be an object')
      const response = await novuRequest(
        { operation: 'updateSubscriber', method: 'PUT', path, body: update },
        config,
      )
      return (
        toSubscriber(dataOf(response.body)) ??
        unexpected('updateSubscriber', response.status, 'a subscriber')
      )
    },

    async deleteSubscriber(subscriberId) {
      await novuRequest(
        { operation: 'deleteSubscriber', method: 'DELETE', path: subscriberPath(subscriberId) },
        config,
      )
    },

    async listSubscribers(options) {
      const response = await novuRequest(
        {
          operation: 'listSubscribers',
          method: 'GET',
          path: '/subscribers',
          query: { page: options?.page, limit: options?.limit },
        },
        config,
      )
      return (
        toPage(response.body, toSubscriber) ??
        unexpected('listSubscribers', response.status, 'a list of subscribers')
      )
    },

    async listNotifications(subscriberId, options) {
      const response = await novuRequest(
        {
          operation: 'listNotifications',
          method: 'GET',
          path: `${subscriberPath(subscriberId)}/notifications/feed`,
          query: {
            page: options?.page,
            limit: options?.limit,
            read: options?.read,
            seen: options?.seen,
            feedIdentifier: options?.feedIdentifier,
          },
        },
        config,
      )
      return (
        toPage(response.body, toNotification) ??
        unexpected('listNotifications', response.status, 'a list of notifications')
      )
    },

    async getUnseenCount(subscriberId) {
      const response = await novuRequest(
        {
          operation: 'getUnseenCount',
          method: 'GET',
          path: `${subscriberPath(subscriberId)}/notifications/unseen`,
          query: { seen: false, limit: 100 },
        },
        config,
      )
      const data = dataOf(response.body)
      const count = isRecord(data) ? data.count : undefined
      return typeof count === 'number'
        ? count
        : unexpected('getUnseenCount', response.status, 'a count')
    },

    async markNotifications(subscriberId, messageIds, markAs) {
      const path = `${subscriberPath(subscriberId)}/messages/mark-as`
      const ids = Array.isArray(messageIds) ? messageIds : [messageIds]
      if (ids.length === 0) throw new TypeError('messageIds must name at least one notification')
      ids.forEach((id) => requireId(id, 'messageIds entry'))
      const response = await novuRequest(
        {
          operation: 'markNotifications',
          method: 'POST',
          path,
          body: { messageId: ids, markAs: requireMarkAs(markAs) },
        },
        config,
      )
      return (
        toList(dataOf(response.body), toNotification) ??
        unexpected('markNotifications', response.status, 'a list of notifications')
      )
    },

    async markAllNotifications(subscriberId, markAs, feedIdentifier) {
      const response = await novuRequest(
        {
          operation: 'markAllNotifications',
          method: 'POST',
          path: `${subscriberPath(subscriberId)}/messages/mark-all`,
          body: { markAs: requireMarkAs(markAs), feedIdentifier },
        },
        config,
      )
      const count = dataOf(response.body)
      return typeof count === 'number'
        ? count
        : unexpected('markAllNotifications', response.status, 'a count')
    },
  }
}

/**
 * The provider implementation, configured from the environment
 * (`NOVU_API_KEY`, `NOVU_BASE_URL`, `NOVU_WORKFLOW_ID`, `NOVU_SUBSCRIBER_ID`).
 * Every value is read on each call, never at import time.
 */
export const provider: NovuNotificationsProvider = createProvider()
