import { createHmac } from 'node:crypto'
import { provider } from '@molecule/api-emails-inbound-agentmail'
const key = Buffer.from('fixture')
process.env.AGENTMAIL_WEBHOOK_SECRET = 'whsec_' + key.toString('base64')
process.env.AGENTMAIL_API_KEY = 'fixture'
process.env.AGENTMAIL_BASE_URL = 'https://agent.example.test///'
process.env.AGENTMAIL_INBOUND_REPLAY_WINDOW_SECONDS = '300'
delete process.env.AGENTMAIL_INBOX_ID
Date.now = () => 1800000000000
const tests = []
for (let i = 0; i < 96; i++) {
  const raw = JSON.stringify({
    event_type: i % 2 ? 'message.received' : 'message.received.spam',
    message: {
      message_id: '<test-' + i + '@mail.test>',
      inbox_id: 'box / #' + i,
      subject: i % 7 ? '🍒' : '',
      text: i % 4 ? 'plain' : undefined,
      html: i % 3 ? undefined : '<p>html</p>',
      timestamp: i % 5 ? '2026-03-10T12:13:14Z' : 'invalid',
      created_at: '2025-01-03T19:00:00.123Z',
      from_: i % 2 ? ' a@test ' : ['x@test', 'z@test'],
      to: [' ', ' recipient@test ', null],
      cc: i % 2 ? 'c@test' : [],
      references: ['<ref>', 3, '  ', 'parent'],
      in_reply_to: '<reply>',
      headers: { 'X-t': ['a', 23, 'c'], 'x-T': 'b', Subject: 'subject' },
      attachments:
        i % 2
          ? []
          : [
              {},
              {
                attachment_id: 'file / 1',
                filename: i % 4 ? 'doc' : '',
                size: 4,
                content_id: i % 4 ? 'inline' : undefined,
                content_type: 'text/plain',
              },
            ],
    },
  })
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    })
    if (url.includes('download.test')) return new Response(new Uint8Array([0, 5, 129, 255]))
    if (url.includes('/attachments/'))
      return Response.json({ download_url: 'https://download.test/content' })
    if (url.endsWith('/reply')) return Response.json({ message_id: 'reply-id' })
    return Response.json({
      message_id: 'wrong',
      inbox_id: 'other',
      text: 'full message',
      html: '<p>full</p>',
    })
  }
  const checks = []
  const prefix = i % 2 ? 'Svix-' : 'Webhook-'
  const id = 'id' + i
  for (const offset of [0, 300, 301, -300, -301]) {
    const stamp = String(1800000000 + offset)
    const signature = createHmac('sha256', key)
      .update(id + '.' + stamp + '.' + raw)
      .digest('base64')
    for (const value of [
      'v2,' + signature,
      'v1,' + signature,
      'v1,no v1,' + signature,
      'v1,AA==',
    ]) {
      const headers = {
        [prefix + 'Id']: id,
        [prefix + 'Timestamp']: stamp,
        [prefix + 'Signature']: value,
      }
      checks.push({ headers, ok: await provider.verifySignature(headers, raw) })
    }
  }
  const email = await provider.parseWebhookPayload({}, raw)
  const reply = {
    textBody: i % 2 ? 'answer' : undefined,
    htmlBody: '<p>reply</p>',
    headers: { 'X-ID': '1' },
    attachments: email.attachments,
  }
  const response = await provider.replyTo(email, reply)
  tests.push({ raw, calls, checks, email, reply, response })
}
console.log(JSON.stringify(tests))
