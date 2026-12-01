/**
 * Email capture provider for molecule.dev.
 *
 * Implements {@link EmailTransport} by recording every `sendMail()` call as an
 * {@link ActivityEvent} instead of (or in addition to) actually sending it. In
 * dev with no ESP key configured this is intercept-only — it returns a
 * synthetic `EmailSendResult` so the app's flow runs unchanged. When wrapped
 * around a real transport it delegates AND tees the captured event.
 *
 * Mirrors the intercept-only shape of `createMockEmail()`
 * (`@molecule/api-testing`).
 *
 * @module
 */

import type { ActivityEvent } from '@molecule/api-activity'
import { getSink } from '@molecule/api-activity'
import { trackBondFailure } from '@molecule/api-analytics'
import type {
  EmailAddress,
  EmailMessage,
  EmailSendResult,
  EmailTransport,
} from '@molecule/api-emails'

/**
 * Records a capture failure separately so that retrying an activity write
 * never causes a second email delivery.
 *
 * @param event - The activity event to record.
 */
async function recordBestEffort(event: ActivityEvent): Promise<void> {
  try {
    await getSink()?.record(event)
  } catch (_error) {
    // Sink exceptions can contain the event payload, including one-time links.
    trackBondFailure({
      bond: 'emails-capture',
      operation: 'record',
      error: { name: 'ActivitySinkError' },
    })
  }
}

/**
 * Normalizes the `to` field of an {@link EmailMessage} into a flat list of
 * email address strings.
 *
 * @param to - The message recipient(s) in any supported shape.
 * @returns The recipient addresses as strings.
 */
function toAddresses(to: EmailMessage['to']): string[] {
  const list = Array.isArray(to) ? to : [to]
  return list.map((addr: string | EmailAddress) => (typeof addr === 'string' ? addr : addr.address))
}

/**
 * Creates an email capture transport.
 *
 * When `realTransport` is provided, each message is delivered through it and
 * the captured event records the real outcome (delegate + tee). When omitted
 * (the dev default), messages are intercepted and a synthetic success result
 * is returned.
 *
 * @param realTransport - Optional real transport to delegate to and tee.
 * @returns An {@link EmailTransport} that records activity for every send.
 */
export function createEmailCaptureProvider(realTransport?: EmailTransport): EmailTransport {
  return {
    async sendMail(message: EmailMessage): Promise<EmailSendResult> {
      const accepted = toAddresses(message.to)
      const id = crypto.randomUUID()

      if (realTransport) {
        try {
          const result = await realTransport.sendMail(message)
          // Best-effort: the real transport already succeeded — a throwing
          // sink here must never turn this into a rejected sendMail().
          await recordBestEffort({
            id,
            type: 'email',
            status: 'sent',
            recipient: accepted[0],
            summary: message.subject,
            payload: message,
            result,
            timestamp: new Date().toISOString(),
          })
          return result
        } catch (error) {
          trackBondFailure({
            bond: 'emails-capture',
            operation: 'send',
            error: { name: 'EmailDeliveryError' },
          })
          // Best-effort: a throwing sink here must not replace the REAL
          // transport error with a sink error — the caller needs to see why
          // the send actually failed.
          await recordBestEffort({
            id,
            type: 'email',
            status: 'failed',
            recipient: accepted[0],
            summary: message.subject,
            payload: message,
            result: { error: 'Email delivery failed' },
            timestamp: new Date().toISOString(),
          })
          throw error
        }
      }

      const result: EmailSendResult = {
        accepted,
        rejected: [],
        messageId: `captured-${id}`,
      }

      // Best-effort: the intercepted (dev, no ESP key) path must keep working
      // with zero configuration even if a bonded sink misbehaves.
      await recordBestEffort({
        id,
        type: 'email',
        status: 'captured',
        recipient: accepted[0],
        summary: message.subject,
        payload: message,
        result,
        timestamp: new Date().toISOString(),
      })

      return result
    },
  }
}

/** Default email capture transport (intercept-only). */
export const provider: EmailTransport = createEmailCaptureProvider()
