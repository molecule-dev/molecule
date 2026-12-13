import { text as readStdin } from 'node:stream/consumers'
import { readFileSync, writeFileSync, existsSync, unlinkSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { bond } from '@molecule/api-bond'
import { resetBondFailureThrottleForTests } from '@molecule/api-analytics'

const tracked = []
bond('analytics', {
  async identify() {},
  async track(event) {
    tracked.push({
      name: event.name,
      bond: event.properties?.bond,
      operation: event.properties?.operation,
      errorName: event.properties?.errorName,
    })
  },
  async page() {},
})

function takeTelemetry() {
  resetBondFailureThrottleForTests()
  return tracked.splice(0, tracked.length)
}

const { directory } = JSON.parse(await readStdin(process.stdin))
const path = join(directory, 'sink')
const sampleFile = join(directory, 'blocked.txt')
writeFileSync(sampleFile, 'secret-file-body')
process.env.SENDMAIL_PATH = path
const { provider } = await import('@molecule/api-emails-sendmail')
const base = {
  from: 'sender@example.invalid',
  to: ['one@example.invalid'],
  subject: 'hello',
  text: 'Hi there',
}
const results = []
for (const [kind, extra] of [
  ['exit:0', {}],
  [
    'exit:0',
    {
      from: { address: 'sender@example.invalid', name: 'Sender Name' },
      to: [{ address: 'one@example.invalid', name: 'One' }, 'two@example.invalid'],
      cc: ['cc@example.invalid'],
      bcc: ['hidden@example.invalid'],
      replyTo: { address: 'reply@example.invalid', name: 'Reply Team' },
      html: '<b>Hi</b><img src="cid:logo1">',
      headers: { 'X-Receipt': 'one' },
      attachments: [
        {
          filename: 'raw.bin',
          contentKind: 'bytes',
          contentData: [1, 2, 255],
          contentType: 'application/octet-stream',
        },
        {
          filename: 'plain.txt',
          contentKind: 'string',
          contentData: 'hello-text',
          contentType: 'text/plain',
        },
        {
          filename: 'b64.txt',
          contentKind: 'base64',
          contentData: Buffer.from('b64-data').toString('base64'),
          encoding: 'base64',
          contentType: 'text/plain',
        },
        {
          filename: 'hex.txt',
          contentKind: 'hex',
          contentData: Buffer.from('hex-data').toString('hex'),
          encoding: 'hex',
          contentType: 'text/plain',
        },
        {
          filename: 'lat.bin',
          contentKind: 'latin1',
          contentData: 'A\u00e9',
          encoding: 'latin1',
          contentType: 'application/octet-stream',
        },
        {
          filename: 'stream.txt',
          contentKind: 'stream',
          contentData: 'streamed',
          contentType: 'text/plain',
        },
        {
          filename: 'logo.png',
          contentKind: 'bytes',
          contentData: [9, 8, 7],
          contentType: 'image/png',
          cid: 'logo1',
        },
      ],
    },
  ],
  [
    'blocked-file',
    { attachments: [{ filename: 'secret.txt', contentKind: 'path', path: sampleFile }] },
  ],
  ['exit:0', { to: ['-bad@example.invalid'] }],
  ['exit:0', { from: '-sender@example.invalid' }],
  ['exit:1', {}],
  ['exit:64', {}],
  ['exit:75', {}],
  ['exit:127', {}],
  ['signal:TERM', {}],
  ['pipe', { text: 'x'.repeat(512 * 1024) }],
  ['eacces', {}],
  ['missing', {}],
]) {
  for (const f of [path, path + '.args', path + '.eml']) if (existsSync(f)) unlinkSync(f)
  if (kind.startsWith('exit:') || kind === 'blocked-file') {
    const code = kind === 'blocked-file' ? 0 : Number(kind.slice(5))
    writeFileSync(
      path,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\ncat > "$0.eml"\nexit ' + code + '\n',
      { mode: 0o700 },
    )
    chmodSync(path, 0o700)
  } else if (kind === 'signal:TERM') {
    writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\nkill -TERM $$\n', {
      mode: 0o700,
    })
    chmodSync(path, 0o700)
  } else if (kind === 'pipe') {
    writeFileSync(path, '#!/bin/sh\nexec 0<&-\nexit 0\n', { mode: 0o700 })
    chmodSync(path, 0o700)
  } else if (kind === 'eacces') {
    writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o600 })
    chmodSync(path, 0o600)
  }

  const descriptor = { ...base, ...extra }
  const wireMessage = {
    ...descriptor,
    attachments: descriptor.attachments?.map((a) => {
      if (a.contentKind === 'bytes')
        return {
          filename: a.filename,
          content: Buffer.from(a.contentData),
          contentType: a.contentType,
          cid: a.cid,
        }
      if (a.contentKind === 'stream')
        return {
          filename: a.filename,
          content: Readable.from([a.contentData]),
          contentType: a.contentType,
          cid: a.cid,
        }
      if (a.contentKind === 'path') return { filename: a.filename, path: a.path }
      return {
        filename: a.filename,
        content: a.contentData,
        encoding: a.encoding,
        contentType: a.contentType,
        cid: a.cid,
      }
    }),
  }
  const row = { message: descriptor, kind }
  try {
    row.result = await provider.sendMail(wireMessage)
  } catch (e) {
    row.error = e.message
    if (e.code) row.errorCode = e.code
  }
  row.telemetry = takeTelemetry()
  if (existsSync(path + '.args')) {
    row.args = readFileSync(path + '.args', 'utf8')
      .trim()
      .split('\n')
  }
  if (existsSync(path + '.eml')) row.mime = readFileSync(path + '.eml', 'utf8')
  results.push(row)
}
process.stdout.write(JSON.stringify(results) + '\n', () => process.exit(0))
