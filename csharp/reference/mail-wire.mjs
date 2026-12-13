import http from 'node:http'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import assert from 'node:assert/strict'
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

let mode = 'ok'
const requests = []
const server = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const rawBuf = Buffer.concat(chunks)
  const raw = rawBuf.toString('utf8')
  const grid = req.url === '/v3/mail/send'
  const ct = req.headers['content-type'] || ''
  let data
  if (grid) {
    data = JSON.parse(raw)
  } else if (ct.startsWith('multipart/form-data')) {
    const fd = await new Response(rawBuf, { headers: { 'content-type': ct } }).formData()
    const fields = {}
    const files = []
    for (const [k, v] of fd.entries()) {
      if (typeof v === 'string') {
        fields[k] = v
      } else {
        files.push({
          field: k,
          filename: v.name,
          type: v.type,
          base64: Buffer.from(await v.arrayBuffer()).toString('base64'),
        })
      }
    }
    data = { fields, files }
  } else {
    data = Object.fromEntries(
      (await new Response(raw, { headers: { 'content-type': ct } }).formData()).entries(),
    )
  }
  requests.push({
    url: req.url,
    scheme: req.headers.authorization.split(' ')[0],
    data,
  })
  if (mode === 'slow') {
    await new Promise((r) => setTimeout(r, 200))
    if (!res.writableEnded) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: '<late@example.invalid>', message: 'Late' }))
    }
    return
  }
  if (mode === '302') {
    res.writeHead(302, { location: 'http://127.0.0.1:' + server.address().port + '/redirected' })
    res.end()
    return
  }
  if (mode === 'sandbox403') {
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: 'Sandbox subdomains are for test purposes only.' }))
    return
  }
  if (mode === 'plain403') {
    res.writeHead(403, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: 'Forbidden domain' }))
    return
  }
  if (typeof mode === 'number') {
    res.writeHead(mode, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ message: 'HTTP ' + mode }))
    return
  }
  res.writeHead(grid ? 202 : 200, { 'content-type': 'application/json', 'x-message-id': 'id-123' })
  res.end(JSON.stringify({ id: '<id-123@example.invalid>', message: 'Queued' }))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const host = 'http://127.0.0.1:' + server.address().port
const mgProviderUrl = new URL('./provider.js', import.meta.resolve('@molecule/api-emails-mailgun'))
let mgVersion = 0
async function freshMailgun(env) {
  for (const k of [
    'MAILGUN_API_KEY',
    'MAILGUN_DOMAIN',
    'MAILGUN_API_HOST',
    'MAILGUN_TEST_MODE',
    'MAILGUN_TIMEOUT_MS',
  ]) {
    delete process.env[k]
  }
  Object.assign(process.env, env)
  return import(mgProviderUrl.href + '?v=' + ++mgVersion)
}

function takeTelemetry() {
  resetBondFailureThrottleForTests()
  return tracked.splice(0, tracked.length)
}

Object.assign(process.env, {
  SENDGRID_BASE_URL: host,
  MAILGUN_API_HOST: host,
  SENDGRID_API_KEY: ['SG', 'fixture', 'local'].join('.'),
  MAILGUN_API_KEY: 'local',
  MAILGUN_DOMAIN: 'example.invalid',
  MAILGUN_TEST_MODE: 'true',
  SENDGRID_TEST_MODE: 'true',
  NO_PROXY: '127.0.0.1',
})

try {
  // 1. Core parity cases (existing)
  const coreRequests = []
  const coreResults = []
  for (const key of ['sendgrid', 'mailgun']) {
    const { sendMail } = await import('@molecule/api-emails-' + key)
    const msg = {
      from: 'dev@example.invalid',
      to: ['one@example.invalid', { address: 'two@example.invalid', name: 'Two' }],
      cc: 'cc@example.invalid',
      bcc: 'bcc@example.invalid',
      replyTo: 'reply@example.invalid',
      subject: 'Hello',
      text: 'Hi',
      html: '<b>hi</b>',
    }
    for (const delta of [
      { subject: 'a\nb' },
      { from: 'a\rb' },
      ...(key === 'sendgrid' ? [{ text: '', html: '' }] : []),
    ]) {
      await assert.rejects(sendMail({ ...msg, ...delta }), (e) => {
        coreResults.push(e.message)
        return true
      })
    }
    if (key === 'sendgrid') {
      msg.attachments = [
        { filename: 'note.txt', content: 'hi', contentType: 'text/plain', cid: 'note' },
      ]
    }
    coreResults.push(await sendMail(msg))
  }
  coreRequests.push(...requests.splice(0, requests.length).map((r) => [r.url, r.scheme, r.data]))
  takeTelemetry()

  // 2. Mailgun edge cases
  const mailgunCases = []
  const baseMsg = {
    from: 'dev@example.invalid',
    to: ['u@example.invalid'],
    subject: 'Hi',
    text: 'Body',
  }

  // 2a. Missing MAILGUN_API_KEY (checked BEFORE MAILGUN_DOMAIN, even when both missing)
  {
    const { sendMail } = await freshMailgun({})
    let err
    try {
      await sendMail(baseMsg)
    } catch (e) {
      err = { message: e.message, statusCode: e.statusCode, errorKey: e.errorKey }
    }
    mailgunCases.push({ name: 'missingApiKey', error: err, telemetry: takeTelemetry() })
  }

  // 2b. Missing MAILGUN_DOMAIN
  {
    const { sendMail } = await freshMailgun({ MAILGUN_API_KEY: 'local' })
    let err
    try {
      await sendMail(baseMsg)
    } catch (e) {
      err = { message: e.message, statusCode: e.statusCode, errorKey: e.errorKey }
    }
    mailgunCases.push({ name: 'missingDomain', error: err, telemetry: takeTelemetry() })
  }

  // 2c. Invalid MAILGUN_API_HOST scheme
  {
    const { sendMail } = await freshMailgun({
      MAILGUN_API_KEY: 'local',
      MAILGUN_DOMAIN: 'example.invalid',
      MAILGUN_API_HOST: 'ftp://bad.invalid',
    })
    let err
    try {
      await sendMail(baseMsg)
    } catch (e) {
      err = { message: e.message }
    }
    mailgunCases.push({ name: 'invalidScheme', error: err, telemetry: takeTelemetry() })
  }

  // 2d. Validation: missing address, CR/LF on to/cc/bcc/replyTo -> prepare telemetry
  {
    const { sendMail } = await freshMailgun({
      MAILGUN_API_KEY: 'local',
      MAILGUN_DOMAIN: 'example.invalid',
      MAILGUN_API_HOST: host,
    })
    for (const [label, delta] of [
      ['missingAddress', { to: [{}] }],
      ['crlfTo', { to: ['bad\n@example.invalid'] }],
      ['crlfCc', { cc: ['bad\r@example.invalid'] }],
      ['crlfBcc', { bcc: ['bad\n@example.invalid'] }],
      ['crlfReplyTo', { replyTo: 'bad\r@example.invalid' }],
    ]) {
      let err
      try {
        await sendMail({ ...baseMsg, ...delta })
      } catch (e) {
        err = { message: e.message }
      }
      mailgunCases.push({ name: label, error: err, telemetry: takeTelemetry() })
    }
  }

  // 2e. Multipart attachments (Buffer, base64, hex, Stream, inline cid vs attachment) + non-ASCII name + sandbox auto o:testmode
  {
    const { sendMail } = await freshMailgun({
      MAILGUN_API_KEY: 'local',
      MAILGUN_DOMAIN: 'sandbox123.mailgun.org',
      MAILGUN_API_HOST: host,
    })
    const res = await sendMail({
      from: { address: 'dev@example.invalid', name: 'José García' },
      to: [{ address: 'to@example.invalid', name: 'Doe, Jane' }],
      subject: 'Multipart',
      text: 'plain',
      attachments: [
        {
          filename: 'raw.bin',
          content: Buffer.from([1, 2, 255]),
          contentType: 'application/octet-stream',
        },
        {
          filename: 'b64.txt',
          content: Buffer.from('hello').toString('base64'),
          encoding: 'base64',
          contentType: 'text/plain',
        },
        {
          filename: 'hex.txt',
          content: Buffer.from('world').toString('hex'),
          encoding: 'hex',
          contentType: 'text/plain',
        },
        {
          filename: 'stream.txt',
          content: Readable.from(['stream-body']),
          contentType: 'text/plain',
          cid: 'inline-1',
        },
      ],
    })
    mailgunCases.push({
      name: 'multipartSandbox',
      result: res,
      request: requests.splice(0, requests.length)[0],
      telemetry: takeTelemetry(),
    })

    // 2f. Sandbox 403 -> tracks MailgunHttp403 BEFORE returning synthetic success
    mode = 'sandbox403'
    const syn = await sendMail(baseMsg)
    requests.splice(0, requests.length)
    mailgunCases.push({
      name: 'sandbox403',
      result: {
        accepted: syn.accepted,
        rejected: syn.rejected,
        response: syn.response,
        hasSandboxId: /^<sandbox-\d+-[a-z0-9]+@sandbox123\.mailgun\.org>$/.test(syn.messageId),
      },
      telemetry: takeTelemetry(),
    })

    // 2g. Non-sandbox 403, 400, 500 -> rejects + tracks MailgunHttp{status}
    for (const [label, m] of [
      ['plain403', 'plain403'],
      ['http400', 400],
      ['http500', 500],
    ]) {
      mode = m
      let failed = false
      try {
        await sendMail(baseMsg)
      } catch {
        failed = true
      }
      requests.splice(0, requests.length)
      mailgunCases.push({ name: label, failed, telemetry: takeTelemetry() })
    }
    mode = 'ok'
  }

  // 2h. Timeout
  {
    const { sendMail } = await freshMailgun({
      MAILGUN_API_KEY: 'local',
      MAILGUN_DOMAIN: 'example.invalid',
      MAILGUN_API_HOST: host,
      MAILGUN_TIMEOUT_MS: '30',
    })
    mode = 'slow'
    let failed = false
    try {
      await sendMail(baseMsg)
    } catch {
      failed = true
    }
    mode = 'ok'
    await new Promise((r) => setTimeout(r, 220))
    requests.splice(0, requests.length)
    mailgunCases.push({ name: 'timeout', failed, telemetry: takeTelemetry() })
  }

  // 3. SendGrid edge cases
  const sendgridCases = []
  const sg = await import('@molecule/api-emails-sendgrid')

  // 3a. Missing SENDGRID_API_KEY
  {
    delete process.env.SENDGRID_API_KEY
    let err
    try {
      await sg.sendMail(baseMsg)
    } catch (e) {
      err = { message: e.message, statusCode: e.statusCode, errorKey: e.errorKey }
    }
    process.env.SENDGRID_API_KEY = ['SG', 'fixture', 'local'].join('.')
    sendgridCases.push({ name: 'missingApiKey', error: err, telemetry: takeTelemetry() })
  }

  // 3b. CR/LF on all address fields + display name + stream attachment rejection
  {
    for (const [label, delta] of [
      ['crlfTo', { to: 'bad\n@example.invalid' }],
      ['crlfCc', { cc: 'bad\r@example.invalid' }],
      ['crlfBcc', { bcc: 'bad\n@example.invalid' }],
      ['crlfReplyTo', { replyTo: 'bad\r@example.invalid' }],
      ['crlfName', { to: { address: 'ok@example.invalid', name: 'Bad\nName' } }],
      ['streamAttachment', { attachments: [{ filename: 's.txt', content: Readable.from(['x']) }] }],
    ]) {
      let err
      try {
        await sg.sendMail({ ...baseMsg, ...delta })
      } catch (e) {
        err = { message: e.message }
      }
      sendgridCases.push({ name: label, error: err, telemetry: takeTelemetry() })
    }
  }

  // 3c. text-only, html-only, SENDGRID_TEST_MODE=false & unset, Buffer/hex/attachment attachments
  {
    process.env.SENDGRID_TEST_MODE = 'false'
    const rText = await sg.sendMail({
      from: 'dev@example.invalid',
      to: 'u@example.invalid',
      subject: 'TextOnly',
      text: 'just text',
      attachments: [
        {
          filename: 'raw.bin',
          content: Buffer.from([1, 2, 255]),
          contentType: 'application/octet-stream',
        },
        {
          filename: 'hex.txt',
          content: Buffer.from('hi').toString('hex'),
          encoding: 'hex',
          contentType: 'text/plain',
        },
      ],
    })
    sendgridCases.push({
      name: 'textOnlyTestFalse',
      result: rText,
      request: requests.splice(0, requests.length)[0],
      telemetry: takeTelemetry(),
    })

    delete process.env.SENDGRID_TEST_MODE
    const rHtml = await sg.sendMail({
      from: 'dev@example.invalid',
      to: 'u@example.invalid',
      subject: 'HtmlOnly',
      html: '<p>html</p>',
    })
    sendgridCases.push({
      name: 'htmlOnlyTestUnset',
      result: rHtml,
      request: requests.splice(0, requests.length)[0],
      telemetry: takeTelemetry(),
    })
  }

  // 3d. 3xx (302), 400, 401, 429, 500 + telemetry
  for (const [label, m] of [
    ['http302', '302'],
    ['http400', 400],
    ['http401', 401],
    ['http429', 429],
    ['http500', 500],
  ]) {
    mode = m
    let failed = false
    try {
      await sg.sendMail(baseMsg)
    } catch {
      failed = true
    }
    requests.splice(0, requests.length)
    sendgridCases.push({ name: label, failed, telemetry: takeTelemetry() })
  }
  mode = 'ok'

  console.log(
    JSON.stringify({
      requests: coreRequests,
      results: coreResults,
      mailgunCases,
      sendgridCases,
    }),
  )
} finally {
  server.close()
}
