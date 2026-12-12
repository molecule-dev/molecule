import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mockTransformersSrc = `
export const env = {}
function unitVec(seed) {
  const raw = Array.from({ length: 768 }, (_, i) => (i === 0 ? seed : 1))
  const norm = Math.hypot(...raw)
  return raw.map((v) => v / norm)
}
export const AutoConfig = {
  from_pretrained: async (m) => ({ model: m, vision_config: {}, audio_config: {} }),
}
export const AutoTokenizer = {
  from_pretrained: async () => (texts, opts) => {
    ;(globalThis.__egLog ??= []).push(['tok', texts, opts])
    return { texts }
  },
}
export const AutoProcessor = {
  from_pretrained: async () => async (t, img, aud) => {
    const aLen = aud ? (Array.isArray(aud) ? aud[0][0].length : aud.length) : null
    ;(globalThis.__egLog ??= []).push(['proc', t, img ? 'img' : null, aLen])
    return { processed: [t, img ? 'img' : null, aLen] }
  },
}
export const RawImage = {
  fromBlob: async (b) => ({ size: b.size }),
}
export const AutoModel = {
  from_pretrained: async () => async (inp) => ({
    sentence_embedding: {
      tolist: () => (inp.texts ? inp.texts.map((t) => unitVec(t.length)) : [unitVec(7)]),
    },
  }),
}
export async function pipeline(_task, _model, opts) {
  return async (texts, callOpts) => ({
    tolist: () =>
      texts.map((t) => [
        t.length,
        callOpts.pooling === 'mean' ? 2 : 1,
        callOpts.normalize ? 1 : 0,
        opts.session_options.intraOpNumThreads,
      ]),
  })
}
`

const workerHookSrc = `
import { registerHooks } from 'node:module'
const src = ${JSON.stringify(mockTransformersSrc)}
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@huggingface/transformers') {
      return { url: 'virtual:mock-transformers', shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'virtual:mock-transformers') {
      return { format: 'module', shortCircuit: true, source: src }
    }
    return next(url, context)
  },
})
`
const workerImportUrl =
  'data:text/javascript;base64,' + Buffer.from(workerHookSrc).toString('base64')

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@huggingface/transformers') {
      return { url: 'virtual:mock-transformers', shortCircuit: true }
    }
    if (specifier === 'node:worker_threads' && context.parentURL?.includes('ai-embeddings')) {
      return { url: 'virtual:mock-wt', shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === 'virtual:mock-transformers') {
      return { format: 'module', shortCircuit: true, source: mockTransformersSrc }
    }
    if (url === 'virtual:mock-wt') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          import * as wt from 'node:worker_threads'
          export class Worker extends wt.Worker {
            constructor(filename, options = {}) {
              super(filename, {
                ...options,
                execArgv: [...(options.execArgv || []), '--import', ${JSON.stringify(workerImportUrl)}],
              })
            }
          }
          export const parentPort = wt.parentPort
          export const workerData = wt.workerData
        `,
      }
    }
    return next(url, context)
  },
})

const eg = await import('@molecule/api-ai-embeddings-embeddinggemma')
const localEmb = await import('@molecule/api-ai-embeddings-local')
const bergamot = await import('@molecule/api-ai-translation-bergamot')
const madlad = await import('@molecule/api-ai-translation-madlad')
const pinecone = await import('@molecule/api-ai-vector-store-pinecone')

function roundVec(v) {
  return v.map((n) => Math.round(n * 1e10) / 1e10)
}

function makeWav16(sampleRate, samples) {
  const dataBytes = samples.length * 2
  const out = new Uint8Array(44 + dataBytes)
  const v = new DataView(out.buffer)
  const w = (s, at) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
  }
  w('RIFF', 0)
  v.setUint32(4, 36 + dataBytes, true)
  w('WAVE', 8)
  w('fmt ', 12)
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  w('data', 36)
  v.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, samples[i], true)
  return Array.from(out)
}

const out = { embeddinggemma: {}, local: [], bergamot: {}, madlad: {}, pinecone: [] }

// --- 1. EmbeddingGemma ---
{
  const wav8 = makeWav16(8000, [0, 8192, 16384, -8192])
  const cases = []
  async function runEg(config, fn) {
    globalThis.__egLog = []
    const item = { config, log: globalThis.__egLog }
    try {
      const p = eg.createProvider(config)
      item.modalities = p.modalities
      item.result = await fn(p)
    } catch (e) {
      item.error = e.message
    }
    cases.push(item)
  }
  await runEg({ batchSize: 2 }, async (p) => {
    const q = await p.embedQuery('red planet?')
    const docs = await p.embedDocuments(['Mars', 'Venus', 'Earth'])
    const code = await p.embed({
      input: 'fn()',
      task: 'code-retrieval',
      inputType: 'query',
      dimensions: 128,
    })
    const cls = await p.embed({
      input: ['news', 'task: clustering | query: pre'],
      task: 'classification',
      dimensions: 256,
    })
    const empty = await p.embed({ input: [] })
    return {
      qLen: q.length,
      qHead: roundVec(q.slice(0, 4)),
      docLens: docs.map((d) => d.length),
      codeLen: code.embeddings[0].length,
      codeHead: roundVec(code.embeddings[0].slice(0, 4)),
      codeModel: code.model,
      codeUsage: code.usage,
      clsLens: cls.embeddings.map((d) => d.length),
      empty,
    }
  })
  await runEg({ applyPrefixes: false, dimensions: 128 }, async (p) => {
    const vec = await p.embedQuery('raw text')
    return { len: vec.length, head: roundVec(vec.slice(0, 4)) }
  })
  await runEg({ modalities: ['text', 'image', 'audio'], dimensions: 128 }, async (p) => {
    const res = await p.embedContent({
      inputs: [
        { text: 'photo', image: { data: new Uint8Array([1, 2, 3, 4]), mimeType: 'image/png' } },
        { audio: { data: new Uint8Array(wav8), mimeType: 'audio/wav' } },
        { text: 'clip <|audio|>', audio: new Uint8Array(wav8) },
      ],
    })
    return { count: res.embeddings.length, lens: res.embeddings.map((e) => e.length) }
  })
  await runEg({}, (p) => p.embedContent({ inputs: [{ image: new Uint8Array([1]) }] }))
  await runEg({}, (p) => p.embedContent({ inputs: [{ video: 'x' }] }))
  await runEg({}, (p) => p.embedContent({ inputs: [{}] }))
  await runEg({}, (p) => p.embed({ input: 'x', dimensions: 300 }))
  await runEg({ modalities: ['video'] }, () => null)
  await runEg({ dtype: 'int2' }, () => null)
  await runEg({ task: 'nope' }, () => null)
  out.embeddinggemma = { wav8, cases }
}

// --- 2. Local Embeddings ---
{
  async function runLocal(config, ops) {
    const p = localEmb.createProvider(config)
    const outcomes = []
    for (const [op, arg] of ops) {
      try {
        outcomes.push({ result: await p[op](arg) })
      } catch (e) {
        outcomes.push({ error: e.message })
      }
    }
    await p.close()
    out.local.push({ config, ops, outcomes })
  }
  await runLocal(
    { batchSize: 2, inferenceThreads: 2, pooling: 'mean', normalize: false, model: 'custom/mini' },
    [
      ['embed', { input: [] }],
      ['embedDocuments', []],
      ['embed', { input: 'hello' }],
      ['embedQuery', 'world'],
      ['embedDocuments', ['a', 'bb', 'ccc', 'dddd', 'eeeee']],
      ['close', undefined],
      ['embedQuery', 'after-close'],
    ],
  )
  await runLocal({}, [['embed', { input: ['hi'] }]])
}

// --- 3. Bergamot ---
{
  const sha = (text) => createHash('sha256').update(text).digest('hex')
  const rec = (fromLang, toLang, fileType, version, filter_expression = '') => {
    const name = `${fileType}.${fromLang}${toLang}.${version}`
    return {
      name,
      fromLang,
      toLang,
      fileType,
      version,
      filter_expression,
      attachment: { hash: sha(name), size: name.length, location: `files/${name}` },
    }
  }
  const pair = (f, t, v, flt = '') =>
    ['model', 'lex', 'vocab'].map((type) => rec(f, t, type, v, flt))
  const records = [
    ...pair('en', 'de', '1.0'),
    ...pair('en', 'de', '2.1'),
    ...pair('en', 'de', '2.2', "env.channel == 'nightly'"),
    ...pair('en', 'de', '3.0'),
    ...pair('en', 'de', '2.3a1'),
    ...pair('de', 'en', '2.0'),
    ...pair('en', 'fr', '2.0', "env.appinfo.OS != 'Android' || env.channel != 'release'"),
    ...pair('en', 'zh-Hans', '1.0'),
  ]
  const tmpDir = mkdtempSync(join(tmpdir(), 'bergamot-ref-'))
  try {
    const fetchImpl = async (input) => {
      const url = String(input)
      if (url.endsWith('/records')) return new Response(JSON.stringify({ data: records }))
      const found = records.find((r) => url.endsWith(r.attachment.location))
      return found ? new Response(found.name) : new Response('missing', { status: 404 })
    }
    const engineCalls = []
    const engine = {
      async translate(req) {
        engineCalls.push({ models: req.models.map((m) => m.key), texts: req.texts, html: req.html })
        return req.texts.map((text) => {
          if (!req.html && text.includes('DROP')) return 'DROPPED_NO_TOKEN'
          if (req.html) return text.replace('You have ', 'Du hast  ').replace(' items', 'Artikel')
          return `[${req.models.map((m) => m.key).join('>')}] ${text}`
        })
      },
      async close() {},
    }
    const p = bergamot.createProvider({
      cacheDir: tmpDir,
      recordsUrl: 'https://bergamot.test/records',
      attachmentsUrl: 'https://bergamot.test/',
      engine,
      fetch: fetchImpl,
    })
    const tDirect = await p.translate({
      text: ['Hi {{name}}', 'DROP You have {{count}} items & more'],
      sourceLang: 'EN-US',
      targetLang: 'DE',
      protect: ['{{name}}', '{{count}}'],
    })
    const tPivot = await p.translate({ text: 'Hallo', sourceLang: 'de', targetLang: 'fr' })
    const tHtml = await p.translate({
      text: '<b>Hi {{name}}</b>',
      sourceLang: 'en',
      targetLang: 'de',
      protect: ['{{name}}'],
      tagHandling: 'html',
    })
    const tSame = await p.translate({ text: 'same', sourceLang: 'en', targetLang: 'en-GB' })
    const tEmpty = await p.translate({ text: [], targetLang: 'de' })
    let unsupported
    try {
      await p.translate({ text: 'x', sourceLang: 'en', targetLang: 'ja' })
    } catch (e) {
      unsupported = {
        message: e.message,
        code: e.code,
        sourceLang: e.sourceLang,
        targetLang: e.targetLang,
      }
    }
    const usage = await p.getUsage()
    out.bergamot = {
      records,
      langCodes: ['DE', 'pt-BR', 'zh', 'zh-TW', 'zh_Hant_HK', 'no', 'iw', 'in', 'tl'].map((c) => [
        c,
        bergamot.toBergamotLanguage(c),
      ]),
      filterChecks: [
        '',
        "env.appinfo.OS != 'Android' || env.channel != 'release'",
        "env.appinfo.OS == 'Android'",
        "env.channel == 'nightly'",
        'unknown()',
      ].map((expr) => [expr, bergamot.matchesServer(expr)]),
      engineCalls,
      tDirect,
      tPivot,
      tHtml,
      tSame,
      tEmpty,
      unsupported,
      sources: await p.getSupportedLanguages('source'),
      targets: await p.getSupportedLanguages('target'),
      usage: { count: usage.characterCount, unlimited: usage.characterLimit === Infinity },
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

// --- 4. MADLAD ---
{
  const calls = []
  let replyIdx = 0
  const replies = [
    [200, { languages: ['de', 'fr', 'zh', 'zh_Hant', 'no', 'ms_Arab'] }],
    // Pass 1 ([0]): item 0 intact, items 1,2,3 dropped
    [200, { translations: ['Hallo [0]!', 'dropped1'] }],
    [200, { translations: ['dropped2', 'dropped3'] }],
    // Pass 2 (<x0/>): item 1 intact, items 2,3 dropped
    [200, { translations: ['Gut <x0/>', 'bad2'] }],
    [200, { translations: ['bad3'] }],
    // Pass 3 (⟦0⟧): item 2 intact, item 3 dropped
    [200, { translations: ['Super ⟦0⟧', 'bad3again'] }],
    // Pass 4 (pieces): item 3 has 2 translatable pieces
    [200, { translations: ['Stück eins', 'Stück zwei'] }],
    // Non-retryable 400 error test
    [400, { error: 'bad input' }],
  ]
  const fetchImpl = async (url, init = {}) => {
    const [status, data] = replies[replyIdx++]
    calls.push([
      String(url),
      init.method ?? 'GET',
      Object.fromEntries(new Headers(init.headers)),
      init.body ? JSON.parse(init.body) : null,
    ])
    return new Response(JSON.stringify(data), { status })
  }
  const p = madlad.createProvider({
    baseUrl: 'https://madlad.test/',
    apiKey: 'mk-1',
    batchSize: 2,
    beamSize: 2,
    maxLength: 128,
    fetch: fetchImpl,
  })
  const langs = await p.getSupportedLanguages()
  const translated = await p.translate({
    text: ['Hello {u}!', 'Good {u}', 'Great {u}', 'Part one {u} part two'],
    sourceLang: 'en',
    targetLang: 'DE',
    protect: ['{u}'],
  })
  let err400
  try {
    await p.translate({ text: 'fail', targetLang: 'zh-TW' })
  } catch (e) {
    err400 = { message: e.message, status: e.status }
  }
  let errUnsupported
  try {
    await p.translate({ text: 'x', targetLang: 'xx' })
  } catch (e) {
    errUnsupported = { message: e.message, code: e.code, targetLang: e.targetLang }
  }
  const empty = await p.translate({ text: [], targetLang: 'de' })
  const usage = await p.getUsage()
  out.madlad = {
    langCodes: ['zh', 'zh-TW', 'nb', 'pt-BR', 'ms_Arab'].map((c) => [
      c,
      madlad.toMadladLanguage(c, new Set(['ms_Arab'])),
    ]),
    replies,
    calls,
    langs,
    translated,
    err400,
    errUnsupported,
    empty,
    usage: { count: usage.characterCount, unlimited: usage.characterLimit === Infinity },
  }
}

// --- 5. Pinecone ---
{
  let emptyKeyErr = null
  try {
    pinecone.createProvider({ apiKey: '' })
  } catch (e) {
    emptyKeyErr = e.message
  }
  const calls = []
  const responses = [
    [
      201,
      {
        name: 'mol-items',
        dimension: 2,
        metric: 'cosine',
        host: 'mol-items.svc.pinecone.io',
        status: { ready: true, state: 'Ready' },
      },
    ],
    [
      200,
      {
        indexes: [
          { name: 'mol-items', host: 'mol-items.svc.pinecone.io', metric: 'cosine' },
          { name: 'other', host: 'other.io', metric: 'cosine' },
        ],
      },
    ],
    [200, { upsertedCount: 100 }],
    [200, { upsertedCount: 2 }],
    [
      200,
      {
        matches: [
          { id: 'a', score: 0.9, values: [1, 0], metadata: { n: 2, _content: 'one' } },
          { id: 'b', score: 0.4, values: [0, 1], metadata: {} },
        ],
      },
    ],
    [
      200,
      {
        vectors: {
          a: { id: 'a', values: [1, 0], metadata: { n: 2, _content: 'one' } },
          b: { id: 'b', values: [0, 1] },
        },
      },
    ],
    [200, {}],
    [202, ''],
    // Second index: euclidean + waitUntilReady: true
    [
      201,
      {
        name: 'mol-euc',
        dimension: 2,
        metric: 'euclidean',
        host: 'mol-euc.svc.pinecone.io',
        status: { ready: true, state: 'Ready' },
      },
    ],
    [
      200,
      {
        name: 'mol-euc',
        dimension: 2,
        metric: 'euclidean',
        host: 'mol-euc.svc.pinecone.io',
        status: { ready: true, state: 'Ready' },
      },
    ],
    [
      200,
      {
        matches: [
          { id: 'x', score: 1.0, values: [1, 0], metadata: { k: 'v' } },
          { id: 'y', score: 3.0, values: [0, 1] },
        ],
      },
    ],
  ]
  globalThis.fetch = async (url, init = {}) => {
    const [status, data] = responses[calls.length]
    const hdrs = Object.fromEntries(new Headers(init.headers))
    delete hdrs['user-agent']
    calls.push([String(url), init.method ?? 'GET', hdrs, init.body ? JSON.parse(init.body) : null])
    const body = typeof data === 'string' ? data : JSON.stringify(data)
    return new Response(body, { status, headers: { 'content-type': 'application/json' } })
  }
  const p = pinecone.createProvider({ apiKey: 'pc-test', waitUntilReady: false })
  await p.createCollection({ name: 'items', dimension: 2, metric: 'cosine' })
  const listed = await p.listCollections()
  const batchRecords = Array.from({ length: 102 }, (_, i) => ({
    id: `r${i}`,
    embedding: [1, 0],
    ...(i === 0 ? { metadata: { n: 2 }, content: 'one' } : {}),
  }))
  await p.upsert({ collection: 'items', records: [] })
  await p.upsert({ collection: 'items', records: batchRecords })
  const queried = await p.query({
    collection: 'items',
    embedding: [1, 0],
    topK: 5,
    minScore: 0.5,
    filter: [
      { field: 'n', operator: 'gte', value: 2 },
      { field: 'type', operator: 'in', value: ['A', 'B'] },
    ],
  })
  const fetchedEmpty = await p.fetch({ collection: 'items', ids: [] })
  const fetched = await p.fetch({ collection: 'items', ids: ['a', 'b'] })
  await p.delete({ collection: 'items', ids: [] })
  await p.delete({ collection: 'items', ids: ['a'] })
  await p.deleteCollection('items')

  const p2 = pinecone.createProvider({
    apiKey: 'pc-test',
    waitUntilReady: true,
    cloud: 'gcp',
    region: 'us-central1',
  })
  await p2.createCollection({ name: 'euc', dimension: 2, metric: 'euclidean' })
  const eucQuery = await p2.query({ collection: 'euc', embedding: [1, 0], minScore: 0.3 })

  out.pinecone = {
    emptyKeyErr,
    responses,
    calls,
    listed,
    queried,
    fetchedEmpty,
    fetched,
    eucQuery,
  }
}

console.log(JSON.stringify(out))
