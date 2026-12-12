import { createHmac, createPrivateKey, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import * as discord from '@molecule/api-channel-discord'
import * as messenger from '@molecule/api-channel-messenger'
import * as slack from '@molecule/api-channel-slack'
import * as telegram from '@molecule/api-channel-telegram'
import * as whatsapp from '@molecule/api-channel-whatsapp'

const now = Math.floor(Date.now() / 1000)

function makeEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  return {
    publicHex: Buffer.from(der.subarray(der.length - 32)).toString('hex'),
    privateKey: createPrivateKey(privateKey.export({ format: 'pem', type: 'pkcs8' })),
  }
}

function signEd25519(privateKey, body, ts = '1700000000') {
  const sig = cryptoSign(
    null,
    Buffer.concat([Buffer.from(ts, 'utf8'), Buffer.from(body, 'utf8')]),
    privateKey,
  )
  return { 'x-signature-ed25519': Buffer.from(sig).toString('hex'), 'x-signature-timestamp': ts }
}

function hmacHex(secret, data) {
  return createHmac('sha256', secret).update(data).digest('hex')
}

function normalizeOutcome(fn) {
  try {
    return { value: fn() }
  } catch (e) {
    return { error: e.message }
  }
}

async function runSend(makeProvider, baseCfg, spec) {
  const calls = []
  let provider
  if (spec.useRest) {
    const rest = {
      async post(route, opts) {
        calls.push({ route, body: opts.body })
        return JSON.parse(spec.reply.raw)
      },
    }
    provider = makeProvider({ ...(spec.config ?? baseCfg), rest })
  } else if (spec.useWebClient) {
    const webClient = {
      chat: {
        async postMessage(args) {
          calls.push({ args })
          if (spec.reply.throwSpec) {
            const err = new Error(spec.reply.throwSpec.message)
            if (spec.reply.throwSpec.code) err.code = spec.reply.throwSpec.code
            if (spec.reply.throwSpec.statusCode) err.statusCode = spec.reply.throwSpec.statusCode
            throw err
          }
          return JSON.parse(spec.reply.raw)
        },
      },
    }
    provider = makeProvider({ ...(spec.config ?? baseCfg), webClient })
  } else {
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) })
      if (spec.reply?.throwError) throw new Error('network down')
      const status = spec.reply?.status ?? 200
      return new Response(spec.reply?.raw ?? '{}', { status })
    }
    provider = makeProvider(spec.config)
  }
  let outcome
  try {
    outcome = { value: await provider.sendMessage(spec.to, spec.message) }
  } catch (e) {
    outcome = { error: e.message }
  }
  return { ...spec, calls, outcome }
}

function runVerify(makeProvider, cases) {
  return cases.map((c) => {
    const p = makeProvider(c.config)
    const body = c.binary ? new TextEncoder().encode(c.body) : c.body
    return { ...c, expected: p.verifyWebhookSignature(c.headers, body) }
  })
}

function runInbound(provider, cases) {
  return cases.map((c) => ({
    ...c,
    outcome: normalizeOutcome(() => provider.parseInbound(c.payload)),
  }))
}

const out = {}

// 1. Discord
{
  const kp = makeEd25519()
  const wrongKp = makeEd25519()
  const baseCfg = {
    botToken: 'disc-tok',
    publicKey: kp.publicHex,
    apiBaseUrl: 'https://discord.example.test/v10',
    timeoutMs: 2500,
  }
  const make = (ovr) => discord.createProvider(ovr === undefined ? baseCfg : ovr)
  const p = make()
  const okRaw = JSON.stringify({ id: '987', timestamp: '2026-05-01T00:00:00.000Z' })
  const sendSpecs = [
    { to: '123', message: { kind: 'text', text: 'hello' }, reply: { raw: okRaw }, fixedTime: true },
    {
      to: 'chan',
      message: {
        kind: 'rich',
        text: 'pick',
        buttons: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
        ],
      },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: 'chan',
      message: {
        kind: 'media',
        attachments: [
          { url: 'https://cdn.example/p.png', contentType: 'image/png', caption: 'pic' },
          { url: 'https://cdn.example/d.pdf', contentType: 'application/pdf' },
          { filename: 'bin.dat' },
        ],
      },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: 'parent',
      message: { kind: 'text', text: 'reply', thread_id: 'th-1' },
      reply: { raw: JSON.stringify({ id: '5' }) },
      fixedTime: false,
    },
    {
      to: 'chan/1 2',
      message: { kind: 'text', text: 'via rest' },
      useRest: true,
      reply: { raw: okRaw },
      fixedTime: true,
    },
    { to: '', message: { kind: 'text', text: 'x' }, reply: { raw: okRaw } },
    { to: '123', message: { kind: 'text', text: 'x' }, config: {}, reply: { raw: okRaw } },
    { to: '123', message: { kind: 'text', text: 'x' }, reply: { status: 401, raw: '{}' } },
    { to: '123', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: 'not-json' } },
    { to: '123', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: '[1,2]' } },
    { to: '123', message: { kind: 'text', text: 'x' }, reply: { throwError: true } },
  ]
  const send = []
  for (const s of sendSpecs) send.push(await runSend(make, baseCfg, s))
  const validHdr = signEd25519(kp.privateKey, '{"type":1}')
  const verify = runVerify(make, [
    { headers: validHdr, body: '{"type":1}' },
    {
      headers: {
        'X-Signature-Ed25519': validHdr['x-signature-ed25519'],
        'X-Signature-Timestamp': validHdr['x-signature-timestamp'],
      },
      body: '{"type":1}',
      binary: true,
    },
    { headers: validHdr, body: '{"type":99}' },
    { headers: { ...validHdr, 'x-signature-timestamp': '1700000001' }, body: '{"type":1}' },
    { headers: signEd25519(wrongKp.privateKey, '{"type":1}'), body: '{"type":1}' },
    { headers: { 'x-signature-timestamp': '1' }, body: 'b' },
    { headers: { 'x-signature-ed25519': 'aa'.repeat(64) }, body: 'b' },
    {
      headers: { ...validHdr, 'x-signature-ed25519': `${validHdr['x-signature-ed25519']}zz` },
      body: '{"type":1}',
    },
    { headers: { ...validHdr, 'x-signature-ed25519': 'ab'.repeat(10) }, body: '{"type":1}' },
    { config: {}, headers: validHdr, body: '{"type":1}' },
  ])
  const inbound = runInbound(p, [
    {
      payload: {
        type: 2,
        channel_id: 'C1',
        member: { user: { id: 'U1' } },
        data: { name: 'help' },
      },
    },
    {
      payload: {
        type: 3,
        channel: { id: 'C2' },
        user: { id: 'U2' },
        data: { custom_id: 'btn-yes' },
        message: {
          attachments: [{ filename: 'a.png', content_type: 'image/png', url: 'https://cdn/a.png' }],
        },
      },
    },
    { payload: { type: 9, author: { id: 'U3' }, content: 'raw relay' } },
    { payload: { type: 5, channel_id: 'C3', user: { id: 'U4' } } },
    { payload: null },
    { payload: 'str' },
  ])
  out.discord = {
    config: baseCfg,
    name: p.name,
    features: p.listSupportedFeatures(),
    send,
    verify,
    inbound,
  }
}

// 2. Messenger
{
  const baseCfg = {
    pageAccessToken: 'EAA_MSG_TOK',
    appSecret: 'msg-secret',
    apiBaseUrl: 'https://graph.example.test/',
    apiVersion: 'v22.0',
    timeoutMs: 2500,
  }
  const make = (ovr) => messenger.createProvider(ovr === undefined ? baseCfg : ovr)
  const p = make()
  const okRaw = JSON.stringify({ recipient_id: '100', message_id: 'mid.1' })
  const sendSpecs = [
    { to: '100', message: { kind: 'text', text: 'hello' }, reply: { raw: okRaw } },
    {
      to: '100',
      config: { ...baseCfg, defaultMessagingType: 'UPDATE', apiVersion: 'v20.0' },
      message: { kind: 'text', text: 'upd' },
      reply: { raw: okRaw },
    },
    {
      to: '100',
      message: {
        kind: 'rich',
        text: 'pick',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      },
      reply: { raw: okRaw },
    },
    {
      to: '100',
      message: {
        kind: 'rich',
        text: 'four',
        buttons: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
          { label: 'C', value: 'c' },
          { label: 'D', value: 'd' },
        ],
      },
      reply: { raw: okRaw },
    },
    {
      to: '100',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://ex/a.png', contentType: 'image/png' }],
      },
      reply: { raw: okRaw },
    },
    {
      to: '100',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://ex/clip.mp4', filename: 'clip.mp4' }],
      },
      reply: { raw: okRaw },
    },
    {
      to: '100',
      message: { kind: 'media', attachments: [{ url: 'https://ex/a.mp3', filename: 'a.mp3' }] },
      reply: { raw: okRaw },
    },
    {
      to: '100',
      message: {
        kind: 'media',
        attachments: [{ url: 'https://ex/a.pdf', contentType: 'application/pdf' }],
      },
      reply: { raw: okRaw },
    },
    { to: '', message: { kind: 'text', text: 'x' }, reply: { raw: okRaw } },
    { to: '100', config: {}, message: { kind: 'text', text: 'x' }, reply: { raw: okRaw } },
    {
      to: '100',
      message: { kind: 'text', text: 'x' },
      reply: { status: 400, raw: '{"error":{"code":190}}' },
    },
    {
      to: '100',
      message: { kind: 'text', text: 'x' },
      reply: { status: 200, raw: '{"error":{"message":"no"}}' },
    },
    { to: '100', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: 'bad-json' } },
    { to: '100', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: '[]' } },
    { to: '100', message: { kind: 'text', text: 'x' }, reply: { throwError: true } },
  ]
  const send = []
  for (const s of sendSpecs) send.push(await runSend(make, baseCfg, s))
  const vBody = '{"object":"page","entry":[]}'
  const sig = `sha256=${hmacHex(baseCfg.appSecret, vBody)}`
  const verify = runVerify(make, [
    { headers: { 'x-hub-signature-256': sig }, body: vBody },
    {
      headers: { 'X-Hub-Signature-256': sig.toUpperCase().replace('SHA256=', 'sha256=') },
      body: vBody,
      binary: true,
    },
    { headers: { 'x-hub-signature-256': `sha256=${hmacHex('wrong', vBody)}` }, body: vBody },
    { headers: {}, body: vBody },
    { headers: { 'x-hub-signature-256': 'sha1=abcd' }, body: vBody },
    { config: {}, headers: { 'x-hub-signature-256': sig }, body: vBody },
  ])
  const wrap = (m) => ({ object: 'page', entry: [{ messaging: [m] }] })
  const inbound = runInbound(p, [
    {
      payload: wrap({
        sender: { id: 'U1' },
        timestamp: 1700000000000,
        message: { mid: 'm1', text: 'hello' },
      }),
      fixedTime: true,
    },
    {
      payload: wrap({
        sender: { id: 'U1' },
        timestamp: 1700000000000,
        message: { text: 'lbl', quick_reply: { payload: 'qr-val' } },
      }),
      fixedTime: true,
    },
    {
      payload: wrap({
        sender: { id: 'U1' },
        timestamp: 1700000000000,
        message: {
          attachments: [
            { type: 'image', payload: { url: 'https://ex/i.jpg' } },
            { type: 'video', payload: { url: 'https://ex/v.mp4' } },
            { type: 'audio', payload: { url: 'https://ex/a.mp3' } },
            { type: 'file', payload: { url: 'https://ex/f.pdf' } },
          ],
        },
      }),
      fixedTime: true,
    },
    {
      payload: wrap({
        sender: { id: 'U1' },
        timestamp: 1700000000000,
        postback: { title: 'Go', payload: 'GO' },
      }),
      fixedTime: true,
    },
    {
      payload: wrap({
        sender: { id: 'U1' },
        timestamp: 1700000000000,
        postback: { title: 'OnlyTitle' },
      }),
      fixedTime: true,
    },
    {
      payload: wrap({ sender: { id: 'U1' }, timestamp: 1700000000000, delivery: { mids: ['m1'] } }),
      fixedTime: true,
    },
    {
      payload: wrap({ sender: { id: 'U1' }, timestamp: 1700000000000, read: { watermark: 1 } }),
      fixedTime: true,
    },
    { payload: null },
    { payload: [] },
    { payload: { object: 'page', entry: [] } },
    { payload: wrap({ sender: { id: 'U1' } }) },
  ])
  out.messenger = {
    config: baseCfg,
    name: p.name,
    features: p.listSupportedFeatures(),
    send,
    verify,
    inbound,
  }
}

// 3. Slack
{
  const baseCfg = {
    botToken: 'xoxb-test',
    signingSecret: 'slack-secret',
    signatureToleranceSeconds: 300,
  }
  const make = (ovr) => slack.createProvider(ovr === undefined ? baseCfg : ovr)
  const p = make()
  const okRaw = JSON.stringify({ ok: true, ts: '1700000000.000100' })
  const sendSpecs = [
    {
      to: 'C1',
      message: { kind: 'text', text: 'hello' },
      useWebClient: true,
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: 'C1',
      message: {
        kind: 'rich',
        text: 'Pick',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      },
      useWebClient: true,
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: 'C1',
      message: { kind: 'rich', buttons: [{ label: 'Only', value: 'o' }] },
      useWebClient: true,
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: 'C1',
      message: {
        kind: 'media',
        text: 'files',
        thread_id: '1699999000.000001',
        attachments: [
          { filename: 'a.png', contentType: 'image/png', url: 'https://ex/a.png', caption: 'cap' },
          { filename: 'b.pdf', contentType: 'application/pdf', url: 'https://ex/b.pdf' },
        ],
      },
      useWebClient: true,
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: 'C1',
      message: { kind: 'text', text: 'hi' },
      useWebClient: true,
      reply: { raw: '{"ok":false}' },
    },
    {
      to: 'C1',
      message: { kind: 'text', text: 'hi' },
      useWebClient: true,
      reply: { raw: '{"ok":true}' },
    },
    {
      to: 'C1',
      message: { kind: 'text', text: 'hi' },
      useWebClient: true,
      reply: { throwSpec: { message: 'platform', code: 'slack_webapi_platform_error' } },
    },
    {
      to: 'C1',
      message: { kind: 'text', text: 'hi' },
      useWebClient: true,
      reply: { throwSpec: { message: 'rl', code: 'slack_webapi_rate_limited_error' } },
    },
    {
      to: 'C1',
      message: { kind: 'text', text: 'hi' },
      useWebClient: true,
      reply: { throwSpec: { message: 'srv', statusCode: 503 } },
    },
    {
      to: 'C1',
      message: { kind: 'text', text: 'hi' },
      useWebClient: true,
      reply: { throwSpec: { message: 'net err' } },
    },
    { to: 'C1', config: {}, message: { kind: 'text', text: 'hi' }, reply: { raw: okRaw } },
  ]
  const send = []
  for (const s of sendSpecs) send.push(await runSend(make, baseCfg, s))
  const sBody = '{"type":"event_callback"}'
  const signSlack = (ts, secret = baseCfg.signingSecret) =>
    `v0=${hmacHex(secret, `v0:${ts}:${sBody}`)}`
  const verify = runVerify(make, [
    {
      headers: { 'X-Slack-Signature': signSlack(now), 'X-Slack-Request-Timestamp': String(now) },
      body: sBody,
    },
    {
      headers: { 'x-slack-signature': signSlack(now), 'x-slack-request-timestamp': String(now) },
      body: sBody,
      binary: true,
    },
    {
      headers: { 'x-slack-signature': 'v0=deadbeef', 'x-slack-request-timestamp': String(now) },
      body: sBody,
    },
    {
      headers: {
        'x-slack-signature': signSlack(now - 600),
        'x-slack-request-timestamp': String(now - 600),
      },
      body: sBody,
    },
    {
      headers: { 'x-slack-signature': signSlack(now), 'x-slack-request-timestamp': 'abc' },
      body: sBody,
    },
    { headers: {}, body: sBody },
    {
      config: {},
      headers: { 'x-slack-signature': signSlack(now), 'x-slack-request-timestamp': String(now) },
      body: sBody,
    },
  ])
  const inbound = runInbound(p, [
    {
      payload: {
        type: 'event_callback',
        event: {
          type: 'message',
          channel: 'C1',
          user: 'U1',
          text: 'hello',
          ts: '1700000000.000100',
        },
      },
      fixedTime: true,
    },
    {
      payload: {
        type: 'event_callback',
        event: {
          type: 'app_mention',
          channel: 'C1',
          user: 'U9',
          text: '<@B> help',
          thread_ts: '1699999000.000001',
          ts: '1700000000.000100',
        },
      },
      fixedTime: true,
    },
    { payload: 'token=abc&user_id=U2&command=%2Fhelp&text=topics+billing' },
    { payload: { command: '/deploy', user_id: 'U7', text: 'staging' } },
    { payload: { unrelated: 'x' } },
    { payload: null },
    { payload: 42 },
  ])
  out.slack = {
    config: baseCfg,
    name: p.name,
    features: p.listSupportedFeatures(),
    send,
    verify,
    inbound,
  }
}

// 4. Telegram
{
  const baseCfg = {
    botToken: '123456:TG_TOK',
    webhookSecret: 'tg-secret',
    apiBaseUrl: 'https://tg.example.test/',
    timeoutMs: 2500,
  }
  const make = (ovr) => telegram.createProvider(ovr === undefined ? baseCfg : ovr)
  const p = make()
  const okRaw = JSON.stringify({ ok: true, result: { message_id: 42, date: 1700000000 } })
  const sendSpecs = [
    { to: '100', message: { kind: 'text', text: 'hello' }, reply: { raw: okRaw }, fixedTime: true },
    {
      to: '100',
      config: { ...baseCfg, defaultParseMode: 'MarkdownV2' },
      message: { kind: 'text', text: '*bold*', thread_id: '7' },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: '100',
      message: {
        kind: 'rich',
        text: 'pick',
        buttons: [
          { label: 'Yes', value: 'yes' },
          { label: 'No', value: 'no' },
        ],
      },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: '100',
      message: {
        kind: 'media',
        text: 'cap!',
        attachments: [{ url: 'https://ex/p.png', contentType: 'image/png' }],
      },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: '100',
      message: { kind: 'media', attachments: [{ url: 'https://ex/p.JPG', filename: 'p.JPG' }] },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    {
      to: '100',
      message: {
        kind: 'media',
        attachments: [
          { url: 'https://ex/a.pdf', contentType: 'application/pdf', caption: 'doc cap' },
        ],
      },
      reply: { raw: okRaw },
      fixedTime: true,
    },
    { to: '100', config: {}, message: { kind: 'text', text: 'x' }, reply: { raw: okRaw } },
    {
      to: '100',
      message: { kind: 'text', text: 'x' },
      reply: { status: 400, raw: '{"ok":false}' },
    },
    {
      to: '100',
      message: { kind: 'text', text: 'x' },
      reply: { status: 200, raw: '{"ok":false}' },
    },
    { to: '100', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: 'bad' } },
    { to: '100', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: '[]' } },
    { to: '100', message: { kind: 'text', text: 'x' }, reply: { throwError: true } },
  ]
  const send = []
  for (const s of sendSpecs) send.push(await runSend(make, baseCfg, s))
  const verify = runVerify(make, [
    { headers: { 'x-telegram-bot-api-secret-token': 'tg-secret' }, body: '' },
    { headers: { 'X-Telegram-Bot-Api-Secret-Token': 'tg-secret' }, body: '' },
    { headers: { 'x-telegram-bot-api-secret-token': 'wrong' }, body: '' },
    { headers: {}, body: '' },
    { config: {}, headers: { 'x-telegram-bot-api-secret-token': 'tg-secret' }, body: '' },
  ])
  const inbound = runInbound(p, [
    {
      payload: {
        update_id: 1,
        message: {
          message_id: 5,
          date: 1700000000,
          from: { id: 99 },
          chat: { id: 99 },
          text: 'hello',
        },
      },
      fixedTime: true,
    },
    {
      payload: {
        update_id: 2,
        channel_post: { message_id: 6, date: 1700000000, chat: { id: -100 }, text: 'announce' },
      },
      fixedTime: true,
    },
    {
      payload: {
        update_id: 3,
        message: {
          message_id: 7,
          date: 1700000000,
          from: { id: 1 },
          chat: { id: -100 },
          caption: 'look',
          message_thread_id: 11,
          photo: [
            { file_id: 's', file_unique_id: 'us' },
            { file_id: 'l', file_unique_id: 'ul' },
          ],
          document: { file_id: 'd1', file_name: 'rep.pdf', mime_type: 'application/pdf' },
        },
      },
      fixedTime: true,
    },
    {
      payload: {
        update_id: 4,
        callback_query: {
          id: 'cb1',
          from: { id: 42 },
          data: 'yes',
          message: { message_id: 1, chat: { id: 1 }, message_thread_id: 7 },
        },
      },
    },
    { payload: { update_id: 5, inline_query: { id: 'iq1', from: { id: 7 }, query: 'cats' } } },
    { payload: { message: { chat: {}, text: 'no sender' } } },
    { payload: null },
    { payload: [] },
    { payload: { update_id: 9 } },
  ])
  out.telegram = {
    config: baseCfg,
    name: p.name,
    features: p.listSupportedFeatures(),
    send,
    verify,
    inbound,
  }
}

// 5. WhatsApp
{
  const baseCfg = {
    accessToken: 'EAA_WA_TOK',
    phoneNumberId: '987654321',
    appSecret: 'wa-secret',
    apiBaseUrl: 'https://graph.example.test/',
    apiVersion: 'v22.0',
    timeoutMs: 2500,
  }
  const make = (ovr) => whatsapp.createProvider(ovr === undefined ? baseCfg : ovr)
  const p = make()
  const okRaw = JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.1' }] })
  const sendSpecs = [
    { to: '15551234567', message: { kind: 'text', text: 'hello' }, reply: { raw: okRaw } },
    {
      to: '15551234567',
      config: { ...baseCfg, apiVersion: 'v23.0' },
      message: { kind: 'text', text: 'v23' },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: {
        kind: 'rich',
        text: 'pick',
        buttons: [
          { label: 'A', value: 'a' },
          { label: 'B', value: 'b' },
          { label: 'C', value: 'c' },
          { label: 'D', value: 'd' },
        ],
      },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: {
        kind: 'rich',
        payload: {
          template: { name: 'order_ok', language: 'en_US', bodyParameters: ['Ada', '#1'] },
        },
      },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'cap',
        attachments: [{ url: 'https://ex/x.png', contentType: 'image/png' }],
      },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        attachments: [
          { url: 'https://ex/x.pdf', contentType: 'application/pdf', filename: 'inv.pdf' },
        ],
      },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'ignored',
        attachments: [{ url: 'https://ex/x.webp', contentType: 'image/webp' }],
      },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: {
        kind: 'media',
        text: 'ignored',
        attachments: [{ url: 'https://ex/x.mp3', filename: 'x.mp3' }],
      },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      message: { kind: 'media', text: 'no url', attachments: [{ contentType: 'image/png' }] },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      config: { phoneNumberId: '1' },
      message: { kind: 'text', text: 'x' },
      reply: { raw: okRaw },
    },
    {
      to: '15551234567',
      config: { accessToken: 't' },
      message: { kind: 'text', text: 'x' },
      reply: { raw: okRaw },
    },
    { to: '15551234567', message: { kind: 'text', text: 'x' }, reply: { raw: '{"messages":[]}' } },
    { to: '15551234567', message: { kind: 'text', text: 'x' }, reply: { status: 401, raw: '{}' } },
    { to: '15551234567', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: 'bad' } },
    { to: '15551234567', message: { kind: 'text', text: 'x' }, reply: { status: 200, raw: '[]' } },
    { to: '15551234567', message: { kind: 'text', text: 'x' }, reply: { throwError: true } },
  ]
  const send = []
  for (const s of sendSpecs) send.push(await runSend(make, baseCfg, s))
  const waBody = '{"hello":"world"}'
  const waSig = `sha256=${hmacHex(baseCfg.appSecret, waBody)}`
  const verify = runVerify(make, [
    { headers: { 'x-hub-signature-256': waSig }, body: waBody },
    {
      headers: {
        'X-Hub-Signature-256': `  sha256=${hmacHex(baseCfg.appSecret, waBody).toUpperCase()}  `,
      },
      body: waBody,
      binary: true,
    },
    { headers: { 'x-hub-signature-256': `sha256=${hmacHex('other', waBody)}` }, body: waBody },
    { headers: {}, body: waBody },
    { headers: { 'x-hub-signature-256': 'deadbeef' }, body: waBody },
    { config: {}, headers: { 'x-hub-signature-256': waSig }, body: waBody },
  ])
  const env = (msg) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ value: { metadata: { phone_number_id: '1' }, messages: [msg] } }] }],
  })
  const inbound = runInbound(p, [
    {
      payload: env({
        id: 'w1',
        from: '1555',
        timestamp: '1700000000',
        type: 'text',
        text: { body: 'hi' },
      }),
      fixedTime: true,
    },
    {
      payload: env({
        id: 'w2',
        from: '1555',
        timestamp: '1700000000',
        type: 'image',
        image: { mime_type: 'image/jpeg', caption: 'look' },
      }),
      fixedTime: true,
    },
    {
      payload: env({
        id: 'w3',
        from: '1555',
        timestamp: '1700000000',
        type: 'document',
        document: { filename: 'r.pdf', mime_type: 'application/pdf' },
      }),
      fixedTime: true,
    },
    {
      payload: env({
        id: 'w4',
        from: '1555',
        timestamp: '1700000000',
        type: 'location',
        location: { latitude: 37.7, longitude: -122.4, name: 'SF', address: '1 Market St' },
      }),
      fixedTime: true,
    },
    {
      payload: env({
        id: 'w5',
        from: '1555',
        timestamp: '1700000000',
        type: 'button',
        button: { payload: 'YES', text: 'Yes' },
      }),
      fixedTime: true,
    },
    {
      payload: env({
        id: 'w6',
        from: '1555',
        timestamp: '1700000000',
        type: 'interactive',
        interactive: { type: 'button_reply', button_reply: { id: 'btn_1', title: 'One' } },
      }),
      fixedTime: true,
    },
    {
      payload: env({
        id: 'w7',
        from: '1555',
        timestamp: '1700000000',
        type: 'interactive',
        interactive: { type: 'list_reply', list_reply: { id: 'lst_1', title: 'List' } },
      }),
      fixedTime: true,
    },
    {
      payload: {
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              { value: { metadata: { display_phone_number: '+1555' }, statuses: [{ id: 'x' }] } },
            ],
          },
        ],
      },
    },
    { payload: null },
    { payload: [] },
    { payload: { object: 'whatsapp_business_account' } },
  ])
  out.whatsapp = {
    config: baseCfg,
    name: p.name,
    features: p.listSupportedFeatures(),
    send,
    verify,
    inbound,
  }
}

console.log(JSON.stringify(out))
