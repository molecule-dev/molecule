import { text as readStdin } from 'node:stream/consumers'
import {
  classifyTextPart,
  detectHasAttachments,
  flattenBodyStructure,
  isAttachmentPart,
  normalizeFolder,
  normalizeSubject,
  parseHeaders,
} from '@molecule/api-imap'
const input = JSON.parse(await readStdin(process.stdin))

const headers = parseHeaders(input.rawHeaders)
const parts = flattenBodyStructure(input.bodyStructure)
const classified = parts.map((p) => ({
  part: p.part,
  type: p.type,
  filename: p.filename ?? null,
  contentId: p.contentId ?? null,
  inline: p.inline,
  textKind: classifyTextPart(p) ?? null,
  isAttachment: isAttachmentPart(p),
}))
const hasAttachments = detectHasAttachments(input.bodyStructure)
const folder = normalizeFolder({
  path: 'INBOX/Travel',
  delimiter: '/',
  subscribed: true,
  specialUse: '\\Archive',
})
const subject = normalizeSubject('  Hello World  ')

process.stdout.write(
  JSON.stringify({
    headers,
    classified,
    hasAttachments,
    folder,
    subject,
  }),
)
