import {
  createProvider,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  MINIMAX_IMAGE_MAX_REFERENCE_IMAGES,
  MINIMAX_IMAGE_MODELS,
  provider as defaultProvider,
} from '@molecule/api-ai-image-generation-minimax'

const matrix = []
const good = { url: 'https://example.invalid/a', b64_json: 'YQ==', revised_prompt: 'new' }
const bad = { error: { message: 'unavailable', code: 19 } }

for (const op of ['edit', 'generate'])
  for (const apiKey of ['', 'fixture'])
    for (const model of [undefined, 'MiniMax-H3-Image-Highspeed', 'other']) {
      const inputs = [
        {},
        { n: 0 },
        { n: 1.5 },
        { n: 10 },
        { n: 11 },
        { size: 'auto' },
        { size: ' 123x234 ' },
        { size: 'abc' },
        { mask: 'Yg==' },
        { images: Array(16).fill('YQ==') },
        {
          images: [
            ' /9j/ ',
            'UklGRgAAAABXRUJQ',
            'YQ',
            ' https://example.invalid/ ',
            'mm_file:foo',
            'data:image/png;base64,aA==',
          ],
          responseFormat: 'base64',
        },
      ]
      for (const [i, input] of inputs.entries())
        for (const [status, reply] of [
          [200, { data: [good] }],
          [200, { data: [bad, good, {}] }],
          [200, { data: [bad, { error: {} }] }],
          [200, {}],
          [400, bad],
          [429, { error: { type: 'quota' } }],
          [503, 'retry later'],
        ]) {
          const config = {
            apiKey,
            baseUrl: ' https://images.example.invalid/v1/// ',
            disablePromptEnhanced: i % 2 === 0,
          }
          const row = {
            op,
            input: { model, image: 'YQ==', prompt: 'flowers', ...input },
            config,
            status,
            reply: typeof reply === 'string' ? reply : JSON.stringify(reply),
            calls: [],
          }
          globalThis.fetch = async (url, init) => {
            row.calls.push({
              url,
              headers: init.headers,
              method: init.method,
              body: JSON.parse(init.body),
            })
            return new Response(row.reply, { status })
          }
          try {
            row.result = await createProvider(config)[op](row.input)
          } catch (e) {
            row.error = e.message
            row.errorStatus = e.status ?? e.statusCode
            row.code = e.code
            row.key = e.errorKey
          }
          matrix.push(row)
        }
    }

const edgeCases = {}

// 1. 2xx non-JSON body -> status 502
{
  globalThis.fetch = async () => new Response('<html>interstitial</html>', { status: 200 })
  try {
    await createProvider({ apiKey: 'fixture', baseUrl: 'https://images.example.invalid' }).generate(
      {
        prompt: 'fox',
      },
    )
  } catch (e) {
    edgeCases.nonJson200 = {
      status: e.status,
      code: e.code ?? null,
      prefix: e.message.slice(
        0,
        'MiniMax Images API error (502): 2xx response with a non-JSON body (HTTP 200):'.length,
      ),
    }
  }
}

// 2. Network failure -> status 0
{
  globalThis.fetch = async () => {
    throw new Error('connect ECONNREFUSED')
  }
  try {
    await createProvider({ apiKey: 'fixture', baseUrl: 'https://images.example.invalid' }).generate(
      {
        prompt: 'fox',
      },
    )
  } catch (e) {
    edgeCases.networkFail = {
      status: e.status,
      code: e.code ?? null,
      prefix: e.message.slice(
        0,
        'MiniMax request to https://images.example.invalid/v1/images/generations failed:'.length,
      ),
    }
  }
}

// 3. Non-2xx unreadable error body -> status preserved, detail "HTTP <status>"
{
  globalThis.fetch = async () => ({
    ok: false,
    status: 502,
    text: async () => {
      throw new TypeError('terminated')
    },
  })
  try {
    await createProvider({ apiKey: 'fixture', baseUrl: 'https://images.example.invalid' }).generate(
      {
        prompt: 'fox',
      },
    )
  } catch (e) {
    edgeCases.unreadableErrorBody = {
      status: e.status,
      code: e.code ?? null,
      message: e.message,
    }
  }
}

// 4. Lazy per-call env resolution (including empty MINIMAX_IMAGE_MODEL -> default)
{
  const lazy = createProvider()
  const steps = []
  delete process.env.MINIMAX_API_KEY
  delete process.env.MINIMAX_BASE_URL
  delete process.env.MINIMAX_IMAGE_MODEL
  try {
    await lazy.generate({ prompt: 'step1' })
  } catch (e) {
    steps.push({ error: e.message, status: e.statusCode, key: e.errorKey })
  }
  process.env.MINIMAX_API_KEY = 'late-key'
  process.env.MINIMAX_BASE_URL = 'https://late.example.invalid/v1/'
  process.env.MINIMAX_IMAGE_MODEL = ''
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ data: [good] }), { status: 200 })
  }
  const r1 = await lazy.generate({ prompt: 'step2' })
  steps.push({ model: r1.model, seen: seen.at(-1) })

  process.env.MINIMAX_IMAGE_MODEL = 'MiniMax-H3-Image-Highspeed'
  const r2 = await lazy.generate({ prompt: 'step3' })
  steps.push({ model: r2.model, seen: seen.at(-1) })
  edgeCases.lazyEnv = steps
}

const constants = {
  name: defaultProvider.name,
  defaultBaseUrl: DEFAULT_BASE_URL,
  defaultModel: DEFAULT_MODEL,
  models: [...MINIMAX_IMAGE_MODELS],
  maxReferenceImages: MINIMAX_IMAGE_MAX_REFERENCE_IMAGES,
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
}

console.log(JSON.stringify({ constants, matrix, edgeCases }))
