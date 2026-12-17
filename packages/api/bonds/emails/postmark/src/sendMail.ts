/**
 * Postmark email sending functionality.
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
import type { PostmarkAttachment, PostmarkSendRequest } from './types.js'

/** A single address or a list of addresses, as the core's message fields allow. */
type AddressField = string | EmailAddress | (string | EmailAddress)[]

/** Display-name characters RFC 5322 allows unquoted (atext plus space). */
const UNQUOTED_NAME = /^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~.]*$/

/** The MIME type sent for an attachment that names none, so every attachment carries a `ContentType`. */
const DEFAULT_ATTACHMENT_CONTENT_TYPE = 'application/octet-stream'

/**
 * Format one address the way Postmark expects: a bare address, or
 * `Name <address>`. The display name is quoted when it holds characters that
 * would otherwise parse as address syntax (`,`, `<`, `"`, non-ASCII) — a comma
 * would split one recipient in two, because Postmark's recipient fields are
 * comma-separated — and any CR/LF in it is collapsed so a display name can
 * never inject a header.
 * @param addr - A string email address or an `EmailAddress` object with name and address.
 * @returns The address string for the request body.
 */
function formatAddress(addr: string | EmailAddress): string {
  if (typeof addr === 'string') return addr
  const name = addr.name?.replace(/[\r\n]+/g, ' ').trim()
  if (!name) return addr.address
  const display = UNQUOTED_NAME.test(name) ? name : `"${name.replace(/(["\\])/g, '\\$1')}"`
  return `${display} <${addr.address}>`
}

/**
 * Normalize a recipient field (single or array) to Postmark's comma-separated
 * address string.
 * @param field - A single address or array of addresses (string or `EmailAddress`).
 * @returns The formatted addresses joined with `, ` (empty for an empty array).
 */
function toAddressList(field: AddressField): string {
  return (Array.isArray(field) ? field : [field]).map(formatAddress).join(', ')
}

/**
 * Extract plain email strings from a recipient field.
 * @param field - A single address or array of addresses (string or `EmailAddress`).
 * @returns An array of plain email strings.
 */
function extractEmails(field: AddressField): string[] {
  return (Array.isArray(field) ? field : [field]).map((a) =>
    typeof a === 'string' ? a : a.address,
  )
}

/**
 * Resolve the sender from the message's `from`. Postmark only sends from a
 * confirmed Sender Signature or a verified domain, so an empty sender can
 * never be delivered; it is refused here, before any request, with the fix in
 * the message.
 * @param from - The message's `from` field.
 * @returns The sender string for the request body.
 * @throws {TypeError} When the message names no sender address.
 */
function resolveFrom(from: string | EmailAddress | undefined): string {
  if (from !== undefined) {
    const address = typeof from === 'string' ? from : from.address
    if (address.trim()) return formatAddress(from)
  }
  throw new TypeError(
    'The email has no from address. Set `from` to an address on a Sender Signature or domain confirmed in Postmark (read it from config, e.g. EMAIL_FROM).',
  )
}

/**
 * Convert a molecule attachment `cid` to Postmark's `ContentID`, which carries
 * the `cid:` scheme the HTML body's `<img src="cid:...">` uses.
 * @param cid - The attachment's content ID, with or without a `cid:` prefix.
 * @returns The `cid:<id>` string.
 */
function toContentId(cid: string): string {
  return /^cid:/i.test(cid) ? cid : `cid:${cid}`
}

/**
 * Convert molecule attachments to Postmark's attachment format (base64 content).
 * @param attachments - The molecule email attachments to convert.
 * @returns The Postmark-format attachments.
 * @throws {Error} When an attachment's content is a stream.
 */
function toPostmarkAttachments(attachments: EmailAttachment[]): PostmarkAttachment[] {
  return attachments.map((att) => {
    let content: string
    if (Buffer.isBuffer(att.content)) {
      content = att.content.toString('base64')
    } else if (typeof att.content === 'string') {
      const encoding = att.encoding && Buffer.isEncoding(att.encoding) ? att.encoding : 'utf-8'
      content = Buffer.from(att.content, encoding).toString('base64')
    } else {
      throw new Error('Stream attachments are not supported by the Postmark provider')
    }

    return {
      Name: att.filename,
      Content: content,
      ContentType: att.contentType || DEFAULT_ATTACHMENT_CONTENT_TYPE,
      ...(att.cid ? { ContentID: toContentId(att.cid) } : {}),
    }
  })
}

/**
 * Sends an email through the Postmark API.
 *
 * @param message - The email message (to, from, subject, text/html, attachments).
 * @returns Send result with accepted addresses, message ID, and status code.
 */
export const sendMail = async (message: EmailMessage): Promise<EmailSendResult> => {
  let request: PostmarkSendRequest
  try {
    if (!process.env.POSTMARK_SERVER_TOKEN) {
      // Tagged config-missing error → the API middleware returns a clean 503 +
      // 'config.notConfigured', and the message carries the registered
      // definition's description + setup URL. Without this guard the request
      // would go out unauthenticated and the caller would get an opaque
      // Postmark 401 that reads like a bad token rather than a missing one.
      throw configNotConfiguredError('POSTMARK_SERVER_TOKEN', 'email sending')
    }
    const from = resolveFrom(message.from)
    request = {
      From: from,
      To: toAddressList(message.to),
      Subject: message.subject,
      ...(message.text ? { TextBody: message.text } : {}),
      ...(message.html ? { HtmlBody: message.html } : {}),
    }

    const cc = message.cc ? toAddressList(message.cc) : ''
    if (cc) request.Cc = cc
    const bcc = message.bcc ? toAddressList(message.bcc) : ''
    if (bcc) request.Bcc = bcc
    if (message.replyTo) request.ReplyTo = formatAddress(message.replyTo)
    if (message.attachments?.length) {
      request.Attachments = toPostmarkAttachments(message.attachments)
    }
  } catch (error) {
    trackBondFailure({
      bond: 'emails-postmark',
      operation: 'prepare',
      error: { name: 'EmailConfigurationOrMessageError' },
    })
    throw error
  }
  // The client reads the server token / message stream / base URL from the
  // environment on each send (honors late-resolved secrets).
  const { status, id } = await getClient().send(request)

  return {
    accepted: extractEmails(message.to),
    rejected: [],
    messageId: id,
    response: String(status),
  }
}
