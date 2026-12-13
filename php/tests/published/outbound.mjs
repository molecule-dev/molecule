import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const out = { sendmail: [], resend: [] }
const message = {
  messageId: '<sample@example.test>',
  from: 'sender@example.test',
  to: [{ name: 'Reader', address: 'reader@example.test' }, 'two@example.test'],
  cc: 'copy@example.test',
  bcc: 'blind@example.test',
  replyTo: 'reply@example.test',
  subject: 'Delivery',
  text: 'Hello World',
}
const dir = await mkdtemp(join(tmpdir(), 'transport-'))
try {
  const binary = join(dir, 'capture')
  process.env.SENDMAIL_PATH = binary
  await writeFile(binary, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\ncat > "$0.mime"\nexit 0\n', {
    mode: 0o700,
  })
  const transport = await import('@molecule/api-emails-sendmail')
  for (const kind of ['success', 'invalid', 'exit', 'missing']) {
    const item = {
      kind,
      message: kind === 'invalid' ? { ...message, to: '-bad@example.test' } : message,
    }
    if (kind === 'exit') await writeFile(binary, '#!/bin/sh\ncat >/dev/null\nexit 12\n')
    if (kind === 'missing') await rm(binary)
    try {
      item.result = await transport.provider.sendMail(item.message)
      item.args = (await readFile(binary + '.args', 'utf8')).trim().split('\n')
      const mime = await readFile(binary + '.mime', 'utf8')
      if (!mime.includes('Hello World') || mime.includes('blind@example.test'))
        throw new Error('Unexpected MIME payload')
    } catch (e) {
      item.error = e.message
    }
    out.sendmail.push(item)
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
const resend = await import('@molecule/api-emails-resend')
process.env.RESEND_BASE_URL = 'https://mail.example.test///'
for (const [kind, status, body] of [
  ['basic', 202, '{"id":"accepted"}'],
  ['rich', 200, '{}'],
  ['invalid', 400, '{"name":"validation_error","message":"bad recipient"}'],
  ['raw', 503, 'busy'],
  ['empty', 500, ''],
  ['header', 200, ''],
  ['stream', 200, ''],
  ['noFrom', 200, ''],
  ['noKey', 200, ''],
]) {
  const item = { kind, status, body, message: { ...message } }
  if (kind === 'rich') {
    delete item.message.from
    item.message.to = [{ name: ' Doe, "Sam"\nJr ', address: 'sam@example.test' }]
    item.message.html = '<b>Hello</b>'
    item.message.attachments = [
      { filename: 'notes.txt', content: '東京', contentType: 'text/plain', cid: 'notes' },
      { filename: 'test.txt', content: 'SGk=', encoding: 'base64' },
    ]
  }
  if (kind === 'header') item.message.subject = 'title\nother'
  if (kind === 'stream') item.message.attachments = [{ filename: 'stream', content: {} }]
  if (kind === 'noFrom') delete item.message.from
  process.env.RESEND_FROM = kind === 'noFrom' ? '' : 'no-reply@example.test'
  process.env.RESEND_API_KEY = kind === 'noKey' ? '' : 'fixture'
  globalThis.fetch = async (url, options) => {
    if (
      options.headers.Authorization !== 'Bearer fixture' ||
      options.redirect !== 'error' ||
      options.method !== 'POST'
    )
      throw new Error('Invalid transport')
    item.request = { url, body: JSON.parse(options.body) }
    return new Response(body, { status })
  }
  try {
    item.result = await resend.provider.sendMail(item.message)
  } catch (e) {
    item.error = e.message
  }
  out.resend.push(item)
}
console.log(JSON.stringify(out))
