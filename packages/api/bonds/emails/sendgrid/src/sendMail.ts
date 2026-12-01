/**
 * SendGrid email sending functionality.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'
import type {
  EmailAddress,
  EmailAttachment,
  EmailMessage,
  EmailSendResult,
} from '@molecule/api-emails'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { getClient } from './transport.js'

/**
 * Normalize an address field to the format SendGrid expects.
 * @param addr - A string email address or an `EmailAddress` object with name and address.
 * @returns A SendGrid-compatible address object.
 */
function toSgAddress(addr: string | EmailAddress): { email: string; name?: string } {
  const fields = typeof addr === 'string' ? [addr] : [addr.address, addr.name]
  if (fields.some((value) => value && /[\r\n]/.test(value))) {
    throw new TypeError('Email addresses must fit on one line')
  }
  if (typeof addr === 'string') return { email: addr }
  return { email: addr.address, name: addr.name }
}

/**
 * Normalize a recipient field (single or array) to an array of SendGrid addresses.
 * @param field - A single address or array of addresses (string or `EmailAddress`).
 * @returns An array of SendGrid-compatible address objects.
 */
function toSgRecipients(
  field: string | EmailAddress | (string | EmailAddress)[],
): { email: string; name?: string }[] {
  const arr = Array.isArray(field) ? field : [field]
  return arr.map(toSgAddress)
}

/**
 * Extract plain email strings from a recipient field.
 * @param field - A single address or array of addresses (string or `EmailAddress`).
 * @returns An array of plain email strings.
 */
function extractEmails(field: string | EmailAddress | (string | EmailAddress)[]): string[] {
  const arr = Array.isArray(field) ? field : [field]
  return arr.map((a) => (typeof a === 'string' ? a : a.address))
}

/**
 * Convert molecule attachments to SendGrid attachment format.
 * @param attachments - The molecule email attachments to convert.
 * @returns An array of SendGrid-format attachments with base64-encoded content.
 */
function toSgAttachments(attachments: EmailAttachment[]): {
  content: string
  filename: string
  type?: string
  disposition?: string
  contentId?: string
}[] {
  return attachments.map((att) => {
    let content: string
    if (Buffer.isBuffer(att.content)) {
      content = att.content.toString('base64')
    } else if (typeof att.content === 'string') {
      content = Buffer.from(att.content, (att.encoding as BufferEncoding) ?? 'utf-8').toString(
        'base64',
      )
    } else {
      throw new Error('Stream attachments are not supported by the SendGrid provider')
    }

    return {
      content,
      filename: att.filename,
      type: att.contentType,
      disposition: att.cid ? 'inline' : 'attachment',
      contentId: att.cid,
    }
  })
}

/**
 * Whether sends should run in SendGrid's sandbox mode: the API validates and
 * accepts the message (auth, payload shape, response headers all exercised
 * for real) but nothing is delivered. Mirrors the Mailgun bond's
 * `MAILGUN_TEST_MODE` escape hatch — the semantic test environments want.
 *
 * @returns `true` when `SENDGRID_TEST_MODE` is `'true'`.
 */
const isTestMode = (): boolean => process.env.SENDGRID_TEST_MODE === 'true'

/**
 * Sends an email through the SendGrid API.
 *
 * @param message - The email message (to, from, subject, text/html, attachments).
 * @returns Send result with accepted addresses, message ID, and status code.
 */
export const sendMail = async (message: EmailMessage): Promise<EmailSendResult> => {
  try {
    if (!process.env.SENDGRID_API_KEY) {
      // Tagged config-missing error → the API middleware returns a clean 503 +
      // 'config.notConfigured', and the message carries the registered
      // definition's description + setup URL. Without this guard, @sendgrid/mail
      // sends the request with no Authorization header and the caller gets an
      // opaque SendGrid 401 ("The provided authorization grant is invalid...")
      // that reads like a bad key rather than a missing one.
      throw configNotConfiguredError('SENDGRID_API_KEY', 'email sending')
    }
    if (/[\r\n]/.test(message.subject)) throw new TypeError('Email subjects must fit on one line')
    const { text, html } = message
    const content = text ? { text, ...(html ? { html } : {}) } : html ? { html } : undefined
    if (!content) throw new Error('SendGrid messages require text or HTML content')
    const msg: Parameters<ReturnType<typeof getClient>['send']>[0] = {
      ...content,
      to: toSgRecipients(message.to),
      from: toSgAddress(message.from),
      subject: message.subject,
    }

    if (message.cc) msg.cc = toSgRecipients(message.cc)
    if (message.bcc) msg.bcc = toSgRecipients(message.bcc)
    if (message.replyTo) msg.replyTo = toSgAddress(message.replyTo)
    if (message.attachments?.length) msg.attachments = toSgAttachments(message.attachments)
    if (isTestMode()) msg.mailSettings = { sandboxMode: { enable: true } }

    // Configure the client lazily from the environment on first send (honors
    // late-resolved secrets), then send.
    const sgClient = getClient()
    const [response] = await sgClient.send(msg)

    return {
      accepted: extractEmails(message.to),
      rejected: [],
      messageId: (response.headers?.['x-message-id'] as string) ?? undefined,
      response: String(response.statusCode),
    }
  } catch (error) {
    // An SDK error can carry its authenticated request, including the message.
    const status = (error as { code?: unknown } | null)?.code
    const name =
      typeof status === 'number' && Number.isInteger(status) && status >= 300 && status < 600
        ? `SendGridHttp${status}`
        : 'SendGridError'
    trackBondFailure({ bond: 'emails-sendgrid', operation: 'send', error: { name } })
    throw error
  }
}
