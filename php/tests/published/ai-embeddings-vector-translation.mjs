import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'

// Hook node:worker_threads & @huggingface/transformers so the REAL published
// @molecule/api-ai-embeddings-local and @molecule/api-ai-embeddings-embeddinggemma
// packages execute completely deterministically without downloading weights.
const localWorkerBatches = []
const gemmaTextCalls = []
const gemmaProcessorCalls = []

globalThis.__MOL_TEST_HOOKS__ = {
  localWorkerBatches,
  gemmaTextCalls,
  gemmaProcessorCalls,
  EventEmitter,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier === 'node:worker_threads' &&
      context.parentURL?.includes('api-ai-embeddings-local')
    ) {
      return { shortCircuit: true, url: 'mol-stub://worker_threads' }
    }
    if (specifier === '@huggingface/transformers') {
      return { shortCircuit: true, url: 'mol-stub://transformers' }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'mol-stub://worker_threads') {
      return {
        shortCircuit: true,
        format: 'module',
        source: `
          const hooks = globalThis.__MOL_TEST_HOOKS__;
          export class Worker extends hooks.EventEmitter {
            constructor(_url, opts) {
              super();
              this.cfg = opts?.workerData ?? {};
            }
            ref() {}
            unref() {}
            postMessage(msg) {
              const batchSize = Math.max(1, this.cfg.batchSize ?? 32);
              const out = [];
              for (let i = 0; i < msg.texts.length; i += batchSize) {
                const chunk = msg.texts.slice(i, i + batchSize);
                hooks.localWorkerBatches.push({ chunk, model: this.cfg.model, pooling: this.cfg.pooling, normalize: this.cfg.normalize });
                for (const t of chunk) out.push([t.length, this.cfg.normalize ? 1 : 0]);
              }
              queueMicrotask(() => this.emit('message', { id: msg.id, vectors: out }));
            }
            async terminate() {}
          }
        `,
      }
    }
    if (url === 'mol-stub://transformers') {
      return {
        shortCircuit: true,
        format: 'module',
        source: `
          const hooks = globalThis.__MOL_TEST_HOOKS__;
          export const env = {};
          export const AutoConfig = {
            async from_pretrained() { return { architectures: ['Gemma3TextModel'] }; },
          };
          export const AutoTokenizer = {
            async from_pretrained() {
              return (texts) => {
                hooks.gemmaTextCalls.push(texts);
                return { __texts: texts };
              };
            },
          };
          export const AutoProcessor = {
            async from_pretrained() {
              return async (texts, images, audios) => {
                hooks.gemmaProcessorCalls.push({
                  texts,
                  hasImage: images !== null,
                  audioLen: audios ? audios[0][0].length : null,
                });
                const label = (texts ? texts[0] : '') + (images ? '|img' : '') + (audios ? '|aud:' + audios[0][0].length : '');
                return { __texts: [label] };
              };
            },
          };
          export const AutoModel = {
            async from_pretrained() {
              return async (inputs) => ({
                sentence_embedding: {
                  tolist: () => inputs.__texts.map((t) => {
                    const v = [];
                    for (let i = 0; i < 768; i++) v.push(((t.charCodeAt(i % Math.max(1, t.length)) + i) % 17) + 1);
                    return v;
                  }),
                },
              });
            },
          };
          export const RawImage = {
            async fromBlob(blob) { return { blobSize: blob.size }; },
          };
        `,
      }
    }
    return nextLoad(url, context)
  },
})

const { createProvider: createPinecone } = await import('@molecule/api-ai-vector-store-pinecone')
const { createProvider: createLocalEmb } = await import('@molecule/api-ai-embeddings-local')
const {
  createProvider: createGemma,
  applyTaskPrefix,
  isEmbeddingTask,
  truncateEmbedding,
  decodeWav,
  resample,
} = await import('@molecule/api-ai-embeddings-embeddinggemma')
const {
  createProvider: createBergamot,
  toBergamotLanguage,
  findProtected,
  maskTokens,
  tokensIntact,
  unmaskTokens,
  maskHtml,
  unmaskHtml,
} = await import('@molecule/api-ai-translation-bergamot')
const {
  createProvider: createMadlad,
  toMadladLanguage,
  splitProtected,
} = await import('@molecule/api-ai-translation-madlad')

const realSetTimeout = globalThis.setTimeout
const runCatch = async (fn) => {
  try {
    return { ok: true, value: await fn() }
  } catch (e) {
    return { ok: false, message: e.message, status: e.status ?? null }
  }
}

const out = {}

// 1. ai-vector-store-pinecone
{
  const requests = []
  const host = 'mol-docs.svc.pinecone.invalid'
  const origFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url
    const method = (
      init.method ??
      (typeof input === 'object' ? input.method : 'GET') ??
      'GET'
    ).toUpperCase()
    const rawBody = init.body ?? null
    const body = typeof rawBody === 'string' && rawBody.length > 0 ? JSON.parse(rawBody) : null
    const headersObj =
      init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : { ...(init.headers ?? {}) }
    requests.push({
      url,
      method,
      body,
      apiKey: headersObj['Api-Key'] ?? headersObj['api-key'] ?? null,
    })

    if (method === 'POST' && url.endsWith('/indexes')) {
      return new Response(
        JSON.stringify({
          name: body.name,
          dimension: body.dimension,
          metric: body.metric,
          host,
          status: { ready: true, state: 'Ready' },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      )
    }
    if (method === 'GET' && url.endsWith('/indexes')) {
      return new Response(
        JSON.stringify({
          indexes: [{ name: 'mol-zebra' }, { name: 'other-ignore' }, { name: 'mol-alpha' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (method === 'GET' && url.includes('/indexes/mol-')) {
      return new Response(
        JSON.stringify({
          name: 'mol-docs',
          dimension: 3,
          metric: 'euclidean',
          host,
          status: { ready: true, state: 'Ready' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (method === 'DELETE' && url.includes('/indexes/mol-')) {
      return new Response('', { status: 202 })
    }
    if (method === 'POST' && url.endsWith('/vectors/upsert')) {
      return new Response(JSON.stringify({ upsertedCount: body.vectors.length }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (method === 'POST' && url.endsWith('/query')) {
      return new Response(
        JSON.stringify({
          matches: [
            { id: 'r1', score: 0.25, values: [1, 0, 0], metadata: { _content: 'hello', tag: 'a' } },
            { id: 'r2', score: 3.0, values: [0, 1, 0], metadata: { tag: 'b' } },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (method === 'GET' && url.includes('/vectors/fetch')) {
      return new Response(
        JSON.stringify({
          vectors: {
            r1: { id: 'r1', values: [1, 0, 0], metadata: { _content: 'hello', tag: 'a' } },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (method === 'POST' && url.endsWith('/vectors/delete')) {
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    throw new Error(`Unhandled Pinecone request: ${method} ${url}`)
  }

  try {
    const p = createPinecone({
      apiKey: 'pc-key',
      cloud: 'gcp',
      region: 'us-central1',
      indexPrefix: 'mol-',
      waitUntilReady: false,
    })
    await p.createCollection({ name: 'docs', dimension: 3, metric: 'euclidean' })
    const listed = await p.listCollections()
    await p.upsert({
      collection: 'docs',
      records: [
        { id: 'r1', embedding: [1, 0, 0], content: 'hello', metadata: { tag: 'a' } },
        { id: 'r2', embedding: [0, 1, 0], metadata: { tag: 'b' } },
      ],
    })
    const queried = await p.query({
      collection: 'docs',
      embedding: [1, 0, 0],
      topK: 5,
      minScore: 0.5,
      filter: [
        { field: 'tag', operator: 'eq', value: 'a' },
        { field: 'rank', operator: 'gte', value: 1 },
      ],
    })
    const fetched = await p.fetch({ collection: 'docs', ids: ['r1'] })
    await p.delete({ collection: 'docs', ids: ['r1'] })
    await p.deleteCollection('docs')

    out.pinecone = {
      name: p.name,
      listed,
      queried,
      fetched,
      requests,
    }
  } finally {
    globalThis.fetch = origFetch
  }
}

// 2. ai-embeddings-local
{
  const p = createLocalEmb({
    model: 'custom/mini',
    pooling: 'mean',
    normalize: false,
    batchSize: 2,
  })
  const emptyEmbed = await p.embed({ input: [] })
  const emptyDocs = await p.embedDocuments([])
  const embSingle = await p.embed({ input: 'hello' })
  const embBatch = await p.embed({ input: ['a', 'bb', 'ccc'] })
  const q = await p.embedQuery('query')
  const docs = await p.embedDocuments(['d1', 'd22', 'd333'])
  await p.close()
  const afterClose = await runCatch(() => p.embed({ input: 'fail' }))

  out.localEmb = {
    name: p.name,
    emptyEmbed,
    emptyDocs,
    embSingle,
    embBatch,
    q,
    docs,
    afterClose,
    batches: localWorkerBatches,
  }
}

// 3. ai-embeddings-embeddinggemma
{
  // Build deterministic 16-bit mono PCM WAV at 8000 Hz (4 samples)
  const wavSamples = [0, 16384, -16384, 8192]
  const wavBuf = Buffer.alloc(44 + wavSamples.length * 2)
  wavBuf.write('RIFF', 0)
  wavBuf.writeUInt32LE(36 + wavSamples.length * 2, 4)
  wavBuf.write('WAVE', 8)
  wavBuf.write('fmt ', 12)
  wavBuf.writeUInt32LE(16, 16)
  wavBuf.writeUInt16LE(1, 20)
  wavBuf.writeUInt16LE(1, 22)
  wavBuf.writeUInt32LE(8000, 24)
  wavBuf.writeUInt32LE(16000, 28)
  wavBuf.writeUInt16LE(2, 32)
  wavBuf.writeUInt16LE(16, 34)
  wavBuf.write('data', 36)
  wavBuf.writeUInt32LE(wavSamples.length * 2, 40)
  wavSamples.forEach((s, i) => wavBuf.writeInt16LE(s, 44 + i * 2))

  const decodedWav = decodeWav(wavBuf)
  const resampled = Array.from(resample(decodedWav, 16000))

  const helpers = {
    isTaskOk: isEmbeddingTask('code-retrieval'),
    isTaskBad: isEmbeddingTask('unknown'),
    prefixQuery: applyTaskPrefix('hello', 'search', 'query'),
    prefixDoc: applyTaskPrefix('hello', 'search', 'document'),
    prefixSym: applyTaskPrefix('hello', 'clustering', 'document'),
    prefixAlready: applyTaskPrefix('task: custom | query: hi', 'search', 'query'),
    truncated: truncateEmbedding([3, 4, 5, 6], 2),
    decodedWav: { sampleRate: decodedWav.sampleRate, samples: Array.from(decodedWav.samples) },
    resampled,
  }

  const ctorErrors = {
    videoModality: await runCatch(() => createGemma({ modalities: ['video'] })),
    badModality: await runCatch(() => createGemma({ modalities: ['pdf'] })),
    badTask: await runCatch(() => createGemma({ task: 'nope' })),
    badDtype: await runCatch(() => createGemma({ dtype: 'int2' })),
    badDevice: await runCatch(() => createGemma({ device: 'tpu' })),
    badDims: await runCatch(() => createGemma({ dimensions: 100 })),
  }

  const pText = createGemma({ dimensions: 128, task: 'search', batchSize: 2 })
  const pMulti = createGemma({ modalities: ['text', 'image', 'audio'], dimensions: 128 })

  const embedEmpty = await pText.embed({ input: [] })
  const embedTexts = await pText.embed({
    input: ['alpha', 'beta', 'gamma'],
    inputType: 'query',
    dimensions: 256,
  })
  const embedQuery = await pText.embedQuery('find me')
  const embedDocs = await pText.embedDocuments(['doc a', 'doc b'])
  const contentErrors = {
    emptyInput: await runCatch(() => pText.embedContent({ inputs: [{}] })),
    videoInput: await runCatch(() => pText.embedContent({ inputs: [{ video: Buffer.from('x') }] })),
    unconfiguredImg: await runCatch(() =>
      pText.embedContent({ inputs: [{ image: Buffer.from('x') }] }),
    ),
    badAudioMime: await runCatch(() =>
      pMulti.embedContent({ inputs: [{ audio: { data: wavBuf, mimeType: 'audio/mp3' } }] }),
    ),
  }
  const contentOk = await pMulti.embedContent({
    inputs: [
      { text: 'plain text only' },
      {
        text: 'caption',
        image: { data: Buffer.from([1, 2, 3]), mimeType: 'image/png' },
        audio: { data: wavBuf, mimeType: 'audio/wav' },
      },
    ],
  })

  out.embeddingGemma = {
    name: pText.name,
    modalitiesText: pText.modalities,
    modalitiesMulti: pMulti.modalities,
    wavB64: wavBuf.toString('base64'),
    helpers,
    ctorErrors,
    embedEmpty,
    embedTexts,
    embedQuery,
    embedDocs,
    contentErrors,
    contentOk,
    textCalls: gemmaTextCalls,
    processorCalls: gemmaProcessorCalls,
  }
}

// 4. ai-translation-bergamot
{
  const cacheDir = mkdtempSync(join(tmpdir(), 'bergamot-test-'))
  try {
    const sha = (s) => createHash('sha256').update(s).digest('hex')
    const makePairRecords = (fromLang, toLang) =>
      ['model', 'lex', 'vocab'].map((fileType) => {
        const content = `${fromLang}-${toLang}-${fileType}`
        return {
          fromLang,
          toLang,
          version: '2.0',
          fileType,
          attachment: {
            filename: `${fromLang}${toLang}.${fileType}.bin`,
            location: `${fromLang}${toLang}/${fileType}.bin`,
            hash: sha(content),
            size: content.length,
          },
        }
      })
    const allRecords = [...makePairRecords('en', 'de'), ...makePairRecords('fr', 'en')]
    const fileMap = new Map()
    for (const r of allRecords) {
      fileMap.set(r.attachment.location, `${r.fromLang}-${r.toLang}-${r.fileType}`)
    }
    const fakeFetch = async (url) => {
      const u = String(url)
      if (u === 'https://records.invalid/models') {
        return new Response(JSON.stringify({ data: allRecords }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      for (const [loc, content] of fileMap.entries()) {
        if (u.endsWith(loc)) return new Response(content, { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }
    const engineCalls = []
    let dropTokenOnce = false
    const p = createBergamot({
      cacheDir,
      recordsUrl: 'https://records.invalid/models',
      attachmentsUrl: 'https://cdn.invalid/',
      fetch: fakeFetch,
      engine: {
        async translate({ models, texts, html }) {
          engineCalls.push({ pairs: models.map((m) => `${m.from}->${m.to}`), texts, html })
          if (dropTokenOnce && !html) {
            dropTokenOnce = false
            return texts.map((t) => t.replace(/⟦\d+⟧/g, 'DROPPED'))
          }
          return texts.map((t) => `[tr:${html ? 'html' : 'txt'}] ${t}`)
        },
        async close() {},
      },
    })

    const helpers = {
      langZhCn: toBergamotLanguage('zh-CN'),
      langZhTw: toBergamotLanguage('zh_TW'),
      langNo: toBergamotLanguage('no-NO'),
      langFr: toBergamotLanguage('fr-CA'),
      found: findProtected('Hello {{name}} & API!', ['{{name}}', 'API']),
      maskedTok: maskTokens('Hello {{name}} & API!', ['{{name}}', 'API']),
      intactYes: tokensIntact('Hallo ⟦0⟧ & ⟦ 1 ⟧!', 2),
      intactNo: tokensIntact('Hallo ⟦0⟧!', 2),
      unmaskedTok: unmaskTokens(
        'Hallo ⟦0⟧ & ⟦ 1 ⟧!',
        findProtected('Hello {{name}} & API!', ['{{name}}', 'API']),
      ),
      maskedHtml: maskHtml('A < B & {{name}}', ['{{name}}'], false),
      unmaskedHtml: unmaskHtml(
        'A &lt; B &amp; <x id="0"></x>!',
        findProtected('A < B & {{name}}!', ['{{name}}']),
        'A < B & {{name}}!',
        false,
      ),
    }

    const sameLang = await p.translate({ text: 'same', sourceLang: 'en', targetLang: 'en' })
    const directProtected = await p.translate({
      text: 'Hello {{user}}!',
      sourceLang: 'en',
      targetLang: 'de',
      protect: ['{{user}}'],
    })
    dropTokenOnce = true
    const htmlFallback = await p.translate({
      text: 'Hi {{user}} & friends',
      sourceLang: 'en',
      targetLang: 'de',
      protect: ['{{user}}'],
    })
    const pivotRoute = await p.translate({ text: ['Bonjour'], sourceLang: 'fr', targetLang: 'de' })
    const markupMode = await p.translate({
      text: '<b>Hello</b> {{x}}',
      sourceLang: 'en',
      targetLang: 'de',
      tagHandling: 'html',
      protect: ['{{x}}'],
    })
    const missingPair = await runCatch(() =>
      p.translate({ text: 'hola', sourceLang: 'es', targetLang: 'de' }),
    )
    const srcLangs = await p.getSupportedLanguages('source')
    const tgtLangs = await p.getSupportedLanguages('target')
    const usage = await p.getUsage()

    out.bergamot = {
      name: p.name,
      helpers,
      sameLang,
      directProtected,
      htmlFallback,
      pivotRoute,
      markupMode,
      missingPair,
      srcLangs: srcLangs.map((l) => l.language),
      tgtLangs: tgtLangs.map((l) => l.language),
      usage: {
        characterCount: usage.characterCount,
        infinite: usage.characterLimit === Number.POSITIVE_INFINITY,
      },
      engineCalls,
    }
  } finally {
    rmSync(cacheDir, { recursive: true, force: true })
  }
}

// 5. ai-translation-madlad
{
  const helpers = {
    langZhTw: toMadladLanguage('zh-TW', new Set(['en', 'fr', 'zh', 'zh_Hant'])),
    langNb: toMadladLanguage('nb-NO', new Set(['en', 'no'])),
    langExact: toMadladLanguage('zh_Hant', new Set(['zh_Hant'])),
    split: splitProtected('Hi {{name}} from ACME!', ['{{name}}', 'ACME']),
  }
  const requests = []
  const delays = []
  let fail503Once = true
  let translateCall = 0
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (typeof ms === 'number' && ms >= 65000) {
      const t = realSetTimeout(cb, ms, ...args)
      if (t && typeof t.unref === 'function') t.unref()
      return t
    }
    if (typeof ms === 'number' && ms > 0) delays.push(ms)
    return realSetTimeout(cb, 0, ...args)
  }
  try {
    const fakeFetch = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase()
      const body = init.body ? JSON.parse(init.body) : null
      requests.push({ url: String(url), method, headers: init.headers ?? {}, body })
      if (String(url).endsWith('/languages')) {
        if (fail503Once) {
          fail503Once = false
          return new Response(JSON.stringify({ error: 'starting up' }), { status: 503 })
        }
        return new Response(JSON.stringify({ languages: ['en', 'fr', 'de', 'zh_Hant'] }), {
          status: 200,
        })
      }
      if (String(url).endsWith('/translate')) {
        translateCall++
        if (body.texts[0] === 'TRIGGER_400') {
          return new Response(JSON.stringify({ error: 'bad input' }), { status: 400 })
        }
        // Call 1 ([0] form): break item 1's marker so it escalates to <x0/>
        // Call 2 (<x0/> form): break it again so it escalates to ⟦0⟧
        // Call 3 (⟦0⟧ form): break it again so it falls back to piece-by-piece
        // Call 4 (pieces): translate each piece cleanly
        const translations = body.texts.map((t) => {
          if (
            t.includes('ESCALATE') &&
            (t.includes('[0]') || t.includes('<x0/>') || t.includes('⟦0⟧'))
          ) {
            return 'BROKEN_MARKER'
          }
          return `FR(${t})`
        })
        return new Response(JSON.stringify({ translations }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }

    const p = createMadlad({
      baseUrl: 'https://madlad.invalid/',
      apiKey: 'ml-key',
      batchSize: 2,
      beamSize: 4,
      maxLength: 512,
      fetch: fakeFetch,
    })
    const langs = await p.getSupportedLanguages()
    const tr = await p.translate({
      text: ['Hello {{user}}!', 'ESCALATE {{tok}} end'],
      sourceLang: 'en',
      targetLang: 'fr',
      protect: ['{{user}}', '{{tok}}'],
    })
    const badLang = await runCatch(() => p.translate({ text: 'hi', targetLang: 'xx' }))
    const err400 = await runCatch(() => p.translate({ text: 'TRIGGER_400', targetLang: 'fr' }))
    const usage = await p.getUsage()

    out.madlad = {
      name: p.name,
      helpers,
      langs: langs.map((l) => l.language),
      tr,
      badLang,
      err400,
      usage: {
        characterCount: usage.characterCount,
        infinite: usage.characterLimit === Number.POSITIVE_INFINITY,
      },
      requests,
      delays,
    }
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

process.stdout.write(JSON.stringify(out))
