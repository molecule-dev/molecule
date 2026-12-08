import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { URLSearchParams } from 'node:url'

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { RoomServiceClient } from 'livekit-server-sdk'

import { createProvider as createQueue } from '@molecule/api-queue-sqs'
import { configFromEnv, createProvider as createUploads } from '@molecule/api-uploads-s3'

const env = process.env
const label = `hono-${randomUUID()}`
const bearer = (token) => ({ authorization: `Bearer ${token}` })
const header = (name, value) => ({ [name]: value })
const basic = (user, password) => ({
  authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
})
const urlWith = (url, query) => `${url}?${new URLSearchParams(query)}`

/** Performs a bounded provider request without forwarding credentials through redirects. */
async function json(url, headers, body) {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(25_000),
  })
  if (!response.ok)
    throw Object.assign(new Error('Vendor request failed'), { status: response.status })
  return response.json()
}

const modelList = (url) => async (key) => {
  assert.ok(Array.isArray((await json(url, bearer(key))).data))
}

const vendors = [
  [
    'anthropic',
    ['ANTHROPIC_API_KEY'],
    'list models',
    async (key) => {
      const data = await json('https://api.anthropic.com/v1/models?limit=1', {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      })
      assert.ok(data.data?.length)
    },
  ],
  [
    'alpha-vantage',
    ['ALPHA_VANTAGE_API_KEY'],
    'quote',
    async (key) => {
      const data = await json(
        urlWith('https://www.alphavantage.co/query', {
          function: 'GLOBAL_QUOTE',
          symbol: 'IBM',
          apikey: key,
        }),
      )
      assert.ok(data['Global Quote']?.['01. symbol'])
    },
  ],
  [
    'axiom',
    ['AXIOM_TOKEN'],
    'list datasets',
    async (key) => {
      assert.ok(Array.isArray(await json('https://api.axiom.co/v1/datasets', bearer(key))))
    },
  ],
  [
    'brave-search',
    ['BRAVE_SEARCH_API_KEY'],
    'search',
    async (key) => {
      const data = await json(
        urlWith('https://api.search.brave.com/res/v1/web/search', { q: 'Tallinn', count: '1' }),
        header('X-Subscription-Token', key),
      )
      assert.ok(data.web?.results?.length)
    },
  ],
  [
    'coinmarketcap',
    ['COINMARKETCAP_API_KEY'],
    'quote',
    async (key) => {
      const data = await json(
        'https://pro-api.coinmarketcap.com/v2/cryptocurrency/quotes/latest?symbol=BTC',
        header('X-CMC_PRO_API_KEY', key),
      )
      assert.equal(data.status?.error_code, 0)
      assert.ok(data.data?.BTC?.length)
    },
  ],
  [
    'daily',
    ['DAILY_CO_API_KEY'],
    'list rooms',
    async (key) => {
      assert.ok(
        Array.isArray((await json('https://api.daily.co/v1/rooms?limit=1', bearer(key))).data),
      )
    },
  ],
  [
    'dashscope',
    ['DASHSCOPE_API_KEY'],
    'list models in the configured region',
    async (key) => {
      const base = env.DASHSCOPE_BASE_URL ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
      await modelList(`${base}/models`)(key)
    },
  ],
  [
    'deepl',
    ['DEEPL_API_KEY'],
    'usage',
    async (key) => {
      const host = key.endsWith(':fx') ? 'api-free.deepl.com' : 'api.deepl.com'
      assert.ok(
        Number.isInteger(
          (await json(`https://${host}/v2/usage`, header('authorization', `DeepL-Auth-Key ${key}`)))
            .character_count,
        ),
      )
    },
  ],
  [
    'deepseek',
    ['DEEPSEEK_API_KEY'],
    'list models',
    modelList('https://api.deepseek.com/v1/models'),
  ],
  [
    'discord',
    ['CHANNEL_DISCORD_BOT_TOKEN'],
    'get bot identity',
    async (key) => {
      assert.equal(
        (await json('https://discord.com/api/v10/users/@me', header('authorization', `Bot ${key}`)))
          .bot,
        true,
      )
    },
  ],
  [
    'doppler',
    ['DOPPLER_TOKEN'],
    'credential identity',
    async (key) => {
      const data = await json('https://api.doppler.com/v3/me', bearer(key))
      assert.equal(data.success, true)
    },
  ],
  [
    'e2b',
    ['E2B_API_KEY'],
    'list sandboxes',
    async (key) => {
      const data = await json('https://api.e2b.app/sandboxes', header('X-API-Key', key))
      assert.ok(Array.isArray(data))
    },
  ],
  [
    'elevenlabs',
    ['ELEVENLABS_API_KEY'],
    'user subscription',
    async (key) => {
      assert.ok(
        (await json('https://api.elevenlabs.io/v1/user/subscription', header('xi-api-key', key)))
          .tier,
      )
    },
  ],
  [
    'google-translate',
    ['GOOGLE_TRANSLATE_API_KEY'],
    'translate test phrase',
    async (key) => {
      const data = await json(
        urlWith('https://translation.googleapis.com/language/translate/v2', { key }),
        {},
        { q: label, source: 'en', target: 'et' },
      )
      assert.ok(data.data?.translations?.[0]?.translatedText)
    },
  ],
  [
    'google-ai',
    ['GOOGLE_AI_API_KEY'],
    'list models',
    async (key) => {
      const data = await json(
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        header('x-goog-api-key', key),
      )
      assert.ok(data.models?.length)
    },
  ],
  [
    'google-maps',
    ['GOOGLE_MAPS_API_KEY'],
    'geocode a public landmark',
    async (key) => {
      const data = await json(
        urlWith('https://maps.googleapis.com/maps/api/geocode/json', {
          address: 'Tallinn Town Hall, Estonia',
          key,
        }),
      )
      if (data.status === 'REQUEST_DENIED')
        throw Object.assign(new Error('API access rejected'), { code: 'REQUEST_DENIED' })
      assert.equal(data.status, 'OK')
      assert.ok(data.results.length)
    },
  ],
  [
    'livekit',
    ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'],
    'list rooms',
    async (url, key, secret) => {
      const client = new RoomServiceClient(url.replace(/^wss:/, 'https:'), key, secret, {
        requestTimeout: 15,
      })
      assert.ok(Array.isArray(await client.listRooms([label])))
    },
  ],
  [
    'mapbox',
    ['MAPBOX_ACCESS_TOKEN'],
    'read a public style with token',
    async (key) => {
      const data = await json(
        urlWith('https://api.mapbox.com/styles/v1/mapbox/streets-v12', { access_token: key }),
      )
      assert.equal(data.version, 8)
    },
  ],
  [
    'mailgun',
    ['MAILGUN_API_KEY', 'MAILGUN_DOMAIN'],
    'read configured domain',
    async (key, domain) => {
      const data = await json(
        `https://api.mailgun.net/v4/domains/${encodeURIComponent(domain)}`,
        basic('api', key),
      )
      assert.ok(data.domain)
    },
  ],
  [
    'minimax',
    ['MINIMAX_API_KEY'],
    'generate a short response',
    async (key) => {
      const data = await json('https://api.minimax.io/v1/chat/completions', bearer(key), {
        model: 'MiniMax-M4',
        messages: [{ role: 'user', content: `Repeat ${label}.` }],
        max_tokens: 96,
      })
      assert.ok(data.choices?.[0]?.message)
    },
  ],
  [
    'mixpanel',
    ['MIXPANEL_TOKEN'],
    'project configuration',
    async (key) => {
      const data = await json(
        urlWith('https://api.mixpanel.com/decide', {
          version: '3',
          lib: 'web',
          token: key,
          distinct_id: label,
        }),
      )
      assert.ok(data && !data.error && (data.config || data.notifications || data.featureFlags))
    },
  ],
  ['moonshot', ['MOONSHOT_API_KEY'], 'list models', modelList('https://api.moonshot.ai/v1/models')],
  [
    'openai',
    ['OPENAI_API_KEY'],
    'generate an embedding',
    async (key) => {
      const data = await json('https://api.openai.com/v1/embeddings', bearer(key), {
        model: 'text-embedding-3-small',
        input: label,
        dimensions: 16,
      })
      assert.equal(data.data?.[0]?.embedding?.length, 16)
    },
  ],
  [
    'openweather',
    ['OPENWEATHER_API_KEY'],
    'weather lookup',
    async (key) => {
      const data = await json(
        urlWith('https://api.openweathermap.org/data/2.5/weather', {
          lat: '59.44',
          lon: '24.75',
          appid: key,
        }),
      )
      assert.ok(Number.isFinite(data.main?.temp))
    },
  ],
  [
    'polygon',
    ['POLYGON_API_KEY'],
    'read previous market close',
    async (key) => {
      const data = await json('https://api.polygon.io/v2/aggs/ticker/AAPL/prev', bearer(key))
      assert.ok(data.results?.length)
    },
  ],
  [
    'posthog',
    ['POSTHOG_API_KEY'],
    'project credential lookup',
    async (key) => {
      const data = await json(
        'https://us.i.posthog.com/flags/?v=2',
        {},
        { api_key: key, distinct_id: label },
      )
      assert.ok(data && !data.error && (data.flags || data.featureFlags))
    },
  ],
  [
    'resend',
    ['RESEND_API_KEY'],
    'list domains',
    async (key) => {
      assert.ok(Array.isArray((await json('https://api.resend.com/domains', bearer(key))).data))
    },
  ],
  [
    'shippo',
    ['SHIPPO_API_KEY'],
    'list carrier accounts',
    async (key) => {
      const data = await json(
        'https://api.goshippo.com/carrier_accounts/?results=1',
        header('authorization', `ShippoToken ${key}`),
      )
      assert.ok(Array.isArray(data.results))
    },
  ],
  [
    'sendgrid',
    ['SENDGRID_API_KEY'],
    'list credential scopes',
    async (key) => {
      assert.ok(
        Array.isArray((await json('https://api.sendgrid.com/v3/scopes', bearer(key))).scopes),
      )
    },
  ],
  [
    'stripe',
    ['STRIPE_SECRET_KEY'],
    'read balance',
    async (key) => {
      assert.equal((await json('https://api.stripe.com/v1/balance', bearer(key))).object, 'balance')
    },
  ],
  [
    'twilio',
    ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'],
    'authenticated lookup for a generated message ID',
    async (sid, token) => {
      const messageId = `SM${randomBytes(16).toString('hex')}`
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages/${messageId}.json`,
        {
          headers: basic(sid, token),
          redirect: 'error',
          signal: AbortSignal.timeout(25_000),
        },
      )
      if (response.status !== 404)
        throw Object.assign(new Error('Unexpected Twilio status'), { status: response.status })
      assert.equal((await response.json()).code, 20404)
    },
  ],
  [
    'slack',
    ['SLACK_BOT_TOKEN'],
    'auth.test',
    async (key) => {
      assert.equal((await json('https://slack.com/api/auth.test', bearer(key), {})).ok, true)
    },
  ],
  [
    'telegram',
    ['CHANNEL_TELEGRAM_BOT_TOKEN'],
    'get bot identity',
    async (key) => {
      assert.equal((await json(`https://api.telegram.org/bot${key}/getMe`)).result?.is_bot, true)
    },
  ],
  ['xai', ['XAI_API_KEY'], 'list models', modelList('https://api.x.ai/v1/models')],
  [
    'zhipu',
    ['ZHIPU_API_KEY'],
    'generate a short response',
    async (key) => {
      const data = await json('https://api.z.ai/api/paas/v4/chat/completions', bearer(key), {
        model: 'glm-4.7',
        messages: [{ role: 'user', content: `Repeat ${label}.` }],
        max_tokens: 96,
      })
      assert.ok(data.choices?.[0]?.message)
    },
  ],
]

/** Round-trips only a test object, preserving the configured bucket and unrelated data. */
async function verifyS3(bucket, client) {
  const object = { Bucket: bucket, Key: `hono-${randomUUID()}` }
  try {
    await client.send(new PutObjectCommand({ ...object, Body: label }))
    assert.equal(
      await (await client.send(new GetObjectCommand(object))).Body.transformToString(),
      label,
    )
  } finally {
    try {
      await client.send(new DeleteObjectCommand(object))
    } finally {
      client.destroy()
    }
  }
}

const aws = [
  [
    'aws-s3',
    ['AWS_S3_BUCKET'],
    'put, read, and delete an isolated object',
    (bucket) => verifyS3(bucket, createUploads({ ...configFromEnv(), maxAttempts: 1 }).client),
  ],
  [
    'aws-s3-deploy',
    ['DEPLOY_TARGET_S3_BUCKET'],
    'put, read, and delete an isolated object',
    (bucket) => {
      const accessKeyId = env.DEPLOY_TARGET_S3_ACCESS_KEY_ID
      const secretAccessKey = env.DEPLOY_TARGET_S3_SECRET_ACCESS_KEY
      return verifyS3(
        bucket,
        new S3Client({
          region: env.DEPLOY_TARGET_S3_REGION || 'auto',
          endpoint: env.DEPLOY_TARGET_S3_ENDPOINT || undefined,
          forcePathStyle: env.DEPLOY_TARGET_S3_FORCE_PATH_STYLE === 'true',
          credentials:
            accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined,
          maxAttempts: 1,
        }),
      )
    },
  ],
  [
    'aws-sqs',
    ['AWS_REGION'],
    'create, send, receive, acknowledge, and delete an isolated queue',
    async () => {
      const provider = createQueue()
      const name = `codex-test-${label}`
      let created = false
      try {
        const queue = await provider.createQueue(name, { messageRetentionSeconds: 60 })
        created = true
        await queue.send({ body: { label } })
        const [message] = await queue.receive({ maxMessages: 1, waitTimeSeconds: 10 })
        assert.deepEqual(message?.body, { label })
        await message.ack()
      } finally {
        try {
          if (created) await provider.deleteQueue(name)
        } finally {
          await provider.close()
        }
      }
    },
  ],
]

const awsOnly = process.argv[2] === '--aws'
const results = await Promise.all(
  (awsOnly ? aws : vendors).map(async ([vendor, keys, operation, run]) => {
    const keysPresent = keys.filter((key) => Boolean(env[key])).length
    if (keysPresent !== keys.length) return { vendor, operation, result: 'credential-unavailable' }
    try {
      await run(...keys.map((key) => env[key]))
      return { vendor, operation, result: 'passed' }
    } catch (error) {
      const status = error.status ?? error.statusCode ?? error.$metadata?.httpStatusCode
      const result =
        status === 401 || status === 403 || error.code === 'REQUEST_DENIED'
          ? 'access-rejected'
          : 'failed'
      return {
        vendor,
        operation,
        result,
        ...(Number.isInteger(status) ? { status } : {}),
        ...(error.code === 'REQUEST_DENIED' ? { code: error.code } : {}),
        error: error.name,
      }
    }
  }),
)
const receipt = {
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  runtime: 'node',
  command: `node scripts/test-hono-live-vendors.mjs${awsOnly ? ' --aws' : ''}`,
  passed: results.filter(({ result }) => result === 'passed').length,
  failed: results.filter(({ result }) => result === 'failed' || result === 'access-rejected')
    .length,
  results,
}
const receiptJSON = JSON.stringify(receipt, null, 2) + '\n'
if (env.HONO_VENDOR_RECEIPT) writeFileSync(env.HONO_VENDOR_RECEIPT, receiptJSON)
process.stdout.write(receiptJSON)
process.exitCode = receipt.failed ? 1 : 0
