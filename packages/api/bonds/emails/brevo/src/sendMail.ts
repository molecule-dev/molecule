/**
 * Brevo email sending functionality.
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
import type { BrevoAddress, BrevoAttachment, BrevoSendRequest } from './types.js'

/** A single address or a list of addresses, as the core's message fields allow. */
type AddressField = string | EmailAddress | (string | EmailAddress)[]

/** The `Name <address>` / `"Name" <address>` string form (no nested angle brackets). */
const NAME_ADDR = /^([^<>]*)<([^<>]*)>[ \t]*$/

/**
 * Trim spaces and tabs only. CR/LF are deliberately kept so the transport's
 * one-line check refuses them instead of the bond silently repairing input.
 * @param value - The raw string.
 * @returns The string without leading/trailing spaces and tabs.
 */
const trimSpaces = (value: string): string => value.replace(/^[ \t]+|[ \t]+$/g, '')

/**
 * Clean a display name: any CR/LF is collapsed to a space so a display name
 * can never inject a header, and surrounding whitespace is trimmed.
 * @param name - The raw display name.
 * @returns The cleaned name, or `undefined` when nothing is left.
 */
function cleanName(name: string | undefined): string | undefined {
  const cleaned = name?.replace(/[\r\n]+/g, ' ').trim()
  return cleaned ? cleaned : undefined
}

/**
 * Remove RFC 5322 quoting from a display name parsed out of a `"Name" <address>`
 * string, so Brevo (which takes the name as a plain JSON field) does not
 * render the quotes.
 * @param name - The cleaned display name.
 * @returns The unquoted name, or `undefined` when nothing is left.
 */
function unquoteName(name: string | undefined): string | undefined {
  const quoted = name === undefined ? null : /^"(.*)"$/.exec(name)
  if (!quoted || quoted[1] === undefined) return name
  return cleanName(quoted[1].replace(/\\(["\\])/g, '$1'))
}

/**
 * Build a Brevo address object, omitting `name` when there is none.
 * @param email - The bare email address.
 * @param name - The display name, if any.
 * @returns The Brevo address.
 */
const withName = (email: string, name: string | undefined): BrevoAddress =>
  name ? { email, name } : { email }

/**
 * Convert one core address to Brevo's `{ email, name }` object. Brevo has no
 * `Name <address>` string form, so a string in that form is split here;
 * a bare string is the email address.
 * @param addr - A string email address (bare or `Name <address>`) or an `EmailAddress` object.
 * @returns The Brevo address object.
 */
function toBrevoAddress(addr: string | EmailAddress): BrevoAddress {
  if (typeof addr !== 'string') return withName(trimSpaces(addr.address), cleanName(addr.name))
  const match = NAME_ADDR.exec(addr)
  if (!match) return { email: trimSpaces(addr) }
  const [, rawName, rawEmail = ''] = match
  return withName(trimSpaces(rawEmail), unquoteName(cleanName(rawName)))
}

/**
 * Normalize a recipient field (single or array) to Brevo's list of address objects.
 * @param field - A single address or array of addresses (string or `EmailAddress`).
 * @returns The Brevo address objects.
 */
function toList(field: AddressField): BrevoAddress[] {
  return (Array.isArray(field) ? field : [field]).map(toBrevoAddress)
}

/**
 * Extract plain email strings from a recipient field.
 * @param field - A single address or array of addresses (string or `EmailAddress`).
 * @returns An array of plain email strings.
 */
function extractEmails(field: AddressField): string[] {
  return toList(field).map((address) => address.email)
}

/**
 * Resolve the sender from the message's `from`. An empty sender is refused
 * here, before any request, with the fix in the message: Brevo only sends
 * from a verified sender or an authenticated domain, so the fix is
 * configuration, not a placeholder address.
 * @param from - The message's `from` field.
 * @returns The Brevo sender object.
 * @throws {TypeError} When the message names no sender address.
 */
function resolveSender(from: string | EmailAddress | undefined): BrevoAddress {
  if (from !== undefined) {
    const sender = toBrevoAddress(from)
    if (sender.email) return sender
  }
  throw new TypeError(
    'The email has no from address. Set `from` to a sender verified in Brevo (Senders, Domains & Dedicated IPs) or an address on a domain authenticated there (read it from config, e.g. EMAIL_FROM).',
  )
}

/**
 * Convert molecule attachments to Brevo's attachment format (base64 content +
 * file name). Brevo derives the MIME type from the file extension, so
 * `contentType` is not sent.
 * @param attachments - The molecule email attachments to convert.
 * @returns The Brevo-format attachments.
 * @throws {TypeError} When an attachment is inline (`cid`) — the Brevo REST API has no content-id field.
 * @throws {Error} When an attachment's content is a stream.
 */
function toBrevoAttachments(attachments: EmailAttachment[]): BrevoAttachment[] {
  return attachments.map((att) => {
    if (att.cid) {
      throw new TypeError(
        `Inline (cid) attachments are not supported by the Brevo provider (${att.filename}): host the image and reference it by an https URL in the HTML instead`,
      )
    }
    let content: string
    if (Buffer.isBuffer(att.content)) {
      content = att.content.toString('base64')
    } else if (typeof att.content === 'string') {
      const encoding = att.encoding && Buffer.isEncoding(att.encoding) ? att.encoding : 'utf-8'
      content = Buffer.from(att.content, encoding).toString('base64')
    } else {
      throw new Error('Stream attachments are not supported by the Brevo provider')
    }

    return { content, name: att.filename }
  })
}

/**
 * Sends an email through the Brevo transactional email API.
 *
 * @param message - The email message (to, from, subject, text/html, attachments).
 * @returns Send result with accepted addresses, message ID, and status code.
 */
export const sendMail = async (message: EmailMessage): Promise<EmailSendResult> => {
  let request: BrevoSendRequest
  try {
    if (!process.env.BREVO_API_KEY) {
      // Tagged config-missing error → the API middleware returns a clean 503 +
      // 'config.notConfigured', and the message carries the registered
      // definition's description + setup URL. Without this guard the request
      // would go out unauthenticated and the caller would get an opaque Brevo
      // 401 that reads like a bad key rather than a missing one.
      throw configNotConfiguredError('BREVO_API_KEY', 'email sending')
    }
    request = {
      sender: resolveSender(message.from),
      to: toList(message.to),
      subject: message.subject,
      ...(message.html ? { htmlContent: message.html } : {}),
      ...(message.text ? { textContent: message.text } : {}),
    }

    const cc = message.cc ? toList(message.cc) : []
    if (cc.length) request.cc = cc
    const bcc = message.bcc ? toList(message.bcc) : []
    if (bcc.length) request.bcc = bcc
    if (message.replyTo) request.replyTo = toBrevoAddress(message.replyTo)
    if (message.attachments?.length) request.attachment = toBrevoAttachments(message.attachments)
  } catch (error) {
    trackBondFailure({
      bond: 'emails-brevo',
      operation: 'prepare',
      error: { name: 'EmailConfigurationOrMessageError' },
    })
    throw error
  }
  // The client reads the API key / base URL from the environment on each
  // send (honors late-resolved secrets).
  const { status, id } = await getClient().send(request)

  return {
    accepted: extractEmails(message.to),
    rejected: [],
    messageId: id,
    response: String(status),
  }
}
