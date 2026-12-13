import {
  classifyTextPart,
  detectHasAttachments,
  flattenBodyStructure,
  isAttachmentPart,
  normalizeFolder,
  normalizeSubject,
  parseHeaders,
} from '@molecule/api-imap'
import fs from 'node:fs'

const input = JSON.parse(fs.readFileSync(0, 'utf8'))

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
