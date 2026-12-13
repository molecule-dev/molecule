import http from 'node:http'
import { EventEmitter } from 'node:events'
import * as aiTools from '@molecule/api-ai-tools'
import * as wfEngine from '@molecule/api-ai-workflow-engine'
import * as aiAgentsLlm from '@molecule/api-ai-agents-llm'
import * as claudeCodeRt from '@molecule/api-agent-runtime-claude-code'
import * as piRt from '@molecule/api-agent-runtime-pi'
import * as imgMinimax from '@molecule/api-ai-image-generation-minimax'
import * as imgOpenai from '@molecule/api-ai-image-generation-openai'
import * as imgStability from '@molecule/api-ai-image-generation-stability'
import * as imgVllm from '@molecule/api-ai-image-generation-vllm-omni'
import * as vidKandinsky from '@molecule/api-ai-video-generation-kandinsky'
import * as vidLtx from '@molecule/api-ai-video-generation-ltx'
import * as vidMinimax from '@molecule/api-ai-video-generation-minimax'
import * as speechAudio8 from '@molecule/api-ai-speech-audio8'
import * as speechConfucius4 from '@molecule/api-ai-speech-confucius4'
import * as speechLlm from '@molecule/api-ai-speech-llm'
import * as speechNemo from '@molecule/api-ai-speech-nemo-speech'
import * as speechWhistle from '@molecule/api-ai-speech-whistle'
import * as embGemma from '@molecule/api-ai-embeddings-embeddinggemma'
import * as embLocal from '@molecule/api-ai-embeddings-local'
import * as trAmazon from '@molecule/api-ai-translation-amazon'
import * as trBergamot from '@molecule/api-ai-translation-bergamot'
import * as trMadlad from '@molecule/api-ai-translation-madlad'
import * as vecPinecone from '@molecule/api-ai-vector-store-pinecone'
import * as ocrTeleocr from '@molecule/api-ocr-teleocr'
import * as ocrTesseract from '@molecule/api-ocr-tesseract'
import * as ocrTextract from '@molecule/api-ocr-textract'
import { setProvider as setAiProvider } from '@molecule/api-ai'
import { bond } from '@molecule/api-bond'

const origLog = console.log
console.log = () => {}
console.warn = () => {}
bond('code-sandbox', {
  name: 'stub',
  create: async () => {
    throw new Error('stub sandbox should not be created')
  },
  destroy: async () => {},
})

function makeWav(samples, sampleRate = 16000) {
  const dataSize = samples.length * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2)
  }
  return buf
}

async function withServer(handler, fn) {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    await handler(req, res, raw)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function catchMsg(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

const out = {}

// 1. ai-tools
{
  const red = aiTools.redactSecrets(
    'API_KEY=sk-secret123\nauthor=alice\n{"password": "current-password", "apiKey": "tok123"}',
  )
  const redCode = aiTools.redactSecretsInCode(
    'export DB_PASSWORD=secret1\nconst apiKeys = "API keys"\n',
  )
  const diff = aiTools.diffLineCount(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])
  const braceGlob = aiTools.expandBraceGlob('*.{ts,tsx}')
  const blockedEnv = Boolean(aiTools.checkBlockedCommand('env'))
  const norm = aiTools.normalizeToolInput(aiTools.TOOL_SCHEMAS.read_file, { filePath: 'a.txt' })
  const missingErr = aiTools.missingParamError(aiTools.TOOL_SCHEMAS.write_file, { foo: 1 }, [
    'path',
    'content',
  ])
  const catalog = aiTools.createDeferredToolCatalog({
    available: () => [
      {
        name: 'read_file',
        description: 'Read a file.',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}),
      },
      {
        name: 'git_push',
        description: 'Push commits. More text.',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}),
      },
    ],
    initialNames: new Set(['read_file']),
  })
  const beforeSelect = catalog.select().map((t) => t.name)
  const loadRes = await catalog.loader.execute({ names: ['git_push'] })
  const afterSelect = catalog.select().map((t) => t.name)
  out.aiTools = {
    toolNames: Object.keys(aiTools.TOOL_SCHEMAS),
    shellQuote: aiTools.shellQuote("a'b"),
    redactSecrets: red,
    redactSecretsInCode: redCode,
    isEnv: [
      aiTools.isEnvFilePath('.env'),
      aiTools.isEnvFilePath('.env.local'),
      aiTools.isEnvFilePath('src/app.ts'),
    ],
    addedMask: [
      Boolean(aiTools.addedRedactionMask("x='[REDACTED]'", "x='a'")),
      Boolean(aiTools.addedRedactionMask("x='[REDACTED]'", "x='[REDACTED]'")),
    ],
    isOutside: [
      aiTools.isOutsideRoot('../etc/passwd', '/workspace'),
      aiTools.isOutsideRoot('src/a.ts', '/workspace'),
    ],
    diff,
    braceGlob,
    blockedEnv,
    normalizedPath: norm.input?.path ?? norm.path,
    missingErr,
    beforeSelect,
    loadRes,
    afterSelect,
  }
}

// 2. ai-workflow-engine
{
  const engine = wfEngine.createWorkflowEngine({
    triggers: {
      webhook: (ctx) => ({ user: ctx.name, score: 85 }),
    },
    actions: {
      notify: (params) => ({ sentTo: params.target, msg: params.text }),
    },
  })
  const runOk = await engine.execute({
    trigger: 'webhook',
    triggerInput: { name: 'Ada' },
    steps: [
      { type: 'condition', expression: '$.score >= 80 && $.user === "Ada"' },
      {
        type: 'action',
        action: 'notify',
        params: { target: '${$.user}', text: 'Score ${$.score}' },
        output: 'delivery.result',
      },
    ],
  })
  const runSkip = await engine.execute({
    trigger: 'webhook',
    triggerInput: { name: 'Ada' },
    steps: [
      { type: 'condition', expression: '$.score < 50' },
      { type: 'action', action: 'notify', params: { target: 'x', text: 'y' } },
    ],
  })
  const runUnknown = await engine.execute({ trigger: 'nope', steps: [] })
  out.workflowEngine = {
    runOk,
    runSkip,
    runUnknown,
    safeEval: [
      wfEngine.safeEvaluateCondition('$.a === 1 && !$.b', { a: 1, b: false }),
      wfEngine.safeEvaluateCondition('$.constructor === Object', {}),
      wfEngine.safeEvaluateCondition('$.items[1] === "b"', { items: ['a', 'b'] }),
    ],
  }
}

// 3. ai-agents-llm
{
  let turn = 0
  const fakeAi = {
    name: 'fake',
    async *chat() {
      turn++
      if (turn === 1) {
        yield { type: 'text', content: 'Checking...' }
        yield { type: 'tool_use', id: 'tc1', name: 'add', input: { a: 2, b: 3 } }
        yield { type: 'done', usage: { inputTokens: 10, outputTokens: 5 } }
      } else {
        yield { type: 'text', content: 'Answer is 5' }
        yield { type: 'done', usage: { inputTokens: 15, outputTokens: 4 } }
      }
    },
  }
  setAiProvider(fakeAi)
  const agentRes = await aiAgentsLlm.provider.run({
    task: 'add 2 and 3',
    tools: [
      {
        name: 'add',
        description: 'add',
        parameters: { type: 'object', properties: {} },
        execute: async ({ a, b }) => ({ sum: a + b }),
      },
    ],
  })
  const errNoTask = await catchMsg(() => aiAgentsLlm.provider.run({}))
  const errBoth = await catchMsg(() =>
    aiAgentsLlm.provider.run({ task: 'x', messages: [{ role: 'user', content: 'y' }] }),
  )
  out.aiAgentsLlm = { agentRes, errNoTask, errBoth }
}

// 4. agent-runtime-claude-code
{
  const badUrl = await claudeCodeRt
    .createProvider({})
    .run({ repoUrl: 'http://evil.com/a/b', prompt: 'hi' }, { env: {} })
  const badToken = await claudeCodeRt
    .createProvider({})
    .run(
      { repoUrl: 'https://github.com/org/repo', prompt: 'hi' },
      { env: { GITHUB_TOKEN: 'not-a-token' } },
    )
  out.claudeCode = {
    name: claudeCodeRt.createProvider({}).name,
    allowedHosts: claudeCodeRt.RUNTIME_ALLOWED_HOSTS,
    badUrlStatus: badUrl.exitStatus,
    badUrlHasMsg: badUrl.logs.includes('https GitHub repo URL'),
    badTokenStatus: badToken.exitStatus,
    badTokenHasMsg: badToken.logs.includes('GITHUB_TOKEN does not look like a GitHub token'),
  }
}

// 5. agent-runtime-pi
{
  const resolved = piRt.resolvePiModel('gpt-6.2-sol', piRt.DEFAULT_MODEL_MAP, piRt.PI_PROVIDERS)
  const badModelErr = await catchMsg(() =>
    piRt.resolvePiModel('unknown-bare', piRt.DEFAULT_MODEL_MAP, piRt.PI_PROVIDERS),
  )
  const jsonl = [
    JSON.stringify({ type: 'session', id: 's1' }),
    JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-6.2-sol',
        stopReason: 'stop',
        usage: { input: 100, output: 25, cacheRead: 10, cacheWrite: 5 },
        content: [{ type: 'text', text: 'Done!' }],
      },
    }),
    JSON.stringify({ type: 'agent_settled' }),
  ].join('\n')
  const records = piRt.splitJsonlRecords(jsonl)
  const summary = piRt.summarizePiEvents(jsonl)
  out.piRuntime = {
    name: piRt.createProvider({}).name,
    allowedHosts: piRt.RUNTIME_ALLOWED_HOSTS,
    resolved,
    badModelErr,
    recordCount: records.length,
    summary,
  }
}

// 6. ai-image-generation-minimax
{
  const res = await withServer(
    (req, res, raw) => {
      const body = JSON.parse(raw.toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            { error: { code: 'nsfw', message: 'blocked' } },
            { url: 'https://cdn.example/img.png', revised_prompt: body.prompt + '!' },
          ],
        }),
      )
    },
    async (baseUrl) => {
      const p = imgMinimax.createProvider({ apiKey: 'mm-key', baseUrl })
      const gen = await p.generate({ prompt: 'a cat', n: 2, size: '1024x1024' })
      const badMask = await catchMsg(() =>
        p.edit({ prompt: 'edit', image: 'https://x/a.png', mask: Buffer.from('x') }),
      )
      const badModel = await catchMsg(() => p.generate({ prompt: 'x', model: 'bad-model' }))
      return { gen, badMask, badModel }
    },
  )
  out.imgMinimax = res
}

// 7. ai-image-generation-openai
{
  let capturedBody = null
  const res = await withServer(
    (req, res, raw) => {
      capturedBody = JSON.parse(raw.toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: 'AAAA', revised_prompt: 'rev' }] }))
    },
    async (baseUrl) => {
      const p = imgOpenai.createProvider({ apiKey: 'oa-key', baseUrl })
      const gen = await p.generate({ prompt: 'sunrise', size: '1600x900', quality: 'high' })
      return { gen, capturedBody }
    },
  )
  out.imgOpenai = res
}

// 8. ai-image-generation-stability
{
  let capturedPath = null
  const res = await withServer(
    (req, res) => {
      capturedPath = req.url
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ image: Buffer.from('pngbytes').toString('base64'), seed: 42 }))
    },
    async (baseUrl) => {
      const p = imgStability.createProvider({ apiKey: 'st-key', baseUrl })
      const gen = await p.generate({ prompt: 'mountain', model: 'core', width: 1920, height: 1080 })
      const up = await p.upscale({ image: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]) })
      return {
        capturedPath,
        genModel: gen.model,
        genSeed: gen.images[0].seed,
        genMime: gen.images[0].mimeType,
        upModel: up.model,
      }
    },
  )
  out.imgStability = res
}

// 9. ai-image-generation-vllm-omni
{
  let capturedBody = null
  const res = await withServer(
    (req, res, raw) => {
      capturedBody = JSON.parse(raw.toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ b64_json: 'BBBB' }] }))
    },
    async (baseUrl) => {
      const p = imgVllm.createProvider({ baseUrl })
      const gen = await p.generate({ prompt: 'logo', size: '1920x1080' })
      const h3StepsErr = await catchMsg(() =>
        p.generateImage({ prompt: 'x', model: imgVllm.MINIMAX_H3_IMAGE_MODEL, steps: 20 }),
      )
      return {
        gen,
        capturedBody,
        nearestQwen: imgVllm.nearestQwenImage21Size('1920x1080'),
        nearestH3: imgVllm.nearestMinimaxH3ImageSize('1920x1080'),
        transparent: imgVllm.transparentPrompt('red star.'),
        h3StepsErr,
      }
    },
  )
  out.imgVllm = res
}

// 10. ai-video-generation-kandinsky
{
  const res = await withServer(
    (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/videos') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'job-1', created_at: 1700000000 }))
      } else if (req.method === 'GET' && req.url === '/v1/videos/job-1') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            id: 'job-1',
            status: 'completed',
            media_type: 'video/mp4',
            duration_s: 5,
          }),
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    },
    async (baseUrl) => {
      const p = vidKandinsky.createProvider({ baseUrl })
      const job = await p.generate({ prompt: 'ocean waves', durationSeconds: 5 })
      const st = await p.getStatus(job.id)
      const badGuidance = await catchMsg(() => p.generate({ prompt: 'x', guidanceScale: 5 }))
      return {
        job,
        st,
        badGuidance,
        dim: vidKandinsky.kandinskyDimension(850),
        frames: vidKandinsky.framesForDuration(5, 24),
      }
    },
  )
  out.vidKandinsky = res
}

// 11. ai-video-generation-ltx
{
  let capturedBody = null
  const res = await withServer(
    (req, res, raw) => {
      if (req.method === 'POST' && req.url === '/v2/text-to-video') {
        capturedBody = JSON.parse(raw.toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'abc123', created_at: '2026-01-01T00:00:00Z' }))
      } else if (req.method === 'GET' && req.url === '/v2/text-to-video/abc123') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({ status: 'completed', result: { video_url: 'https://cdn.ltx/v.mp4' } }),
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    },
    async (baseUrl) => {
      const p = vidLtx.createProvider({ apiKey: 'ltx-key', baseUrl })
      const job = await p.generate({ prompt: 'forest rain' })
      const st = await p.getStatus(job.id)
      const durReqErr = await catchMsg(() => p.generate({ prompt: 'x', model: 'ltx-2-3-fast' }))
      return { job, st, capturedBody, durReqErr }
    },
  )
  out.vidLtx = res
}

// 12. ai-video-generation-minimax
{
  let capturedBody = null
  const res = await withServer(
    (req, res, raw) => {
      if (req.method === 'POST' && req.url === '/v2/video_generation') {
        capturedBody = JSON.parse(raw.toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ task_id: 'task-99' }))
      } else if (req.method === 'GET' && req.url === '/v2/query/video_generation/task-99') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            task: {
              id: 'task-99',
              status: 'succeeded',
              created_at: 1700000000,
              updated_at: 1700000010,
              duration: 5,
              content: { url: 'https://cdn.mm/v.mp4' },
            },
          }),
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    },
    async (baseUrl) => {
      const p = vidMinimax.createProvider({ apiKey: 'mm-key', baseUrl })
      const job = await p.generate({ prompt: 'drone shot', resolution: '1920x1080' })
      const st = await p.getStatus(job.id)
      const err480 = await catchMsg(() => p.generate({ prompt: 'x', resolution: '640x480' }))
      return { job, st, capturedBody, err480 }
    },
  )
  out.vidMinimax = res
}

// 13. ai-speech-audio8
{
  const wav = makeWav([0, 1000, -1000, 500], 16000)
  const sent = []
  const p = speechAudio8.createProvider({
    socketFactory: (_url, _headers, handlers) => {
      queueMicrotask(() => handlers.onOpen())
      return {
        send: (data) => {
          const parsed = JSON.parse(data)
          sent.push(parsed)
          if (parsed.type === 'input_audio_buffer.commit' && parsed.final === true) {
            queueMicrotask(() => {
              handlers.onMessage(JSON.stringify({ type: 'transcription.delta', delta: 'hel' }))
              handlers.onMessage(JSON.stringify({ type: 'transcription.done', text: 'hello' }))
            })
          }
        },
        close: () => {},
      }
    },
  })
  const tr = await p.transcribe({ audio: wav, language: 'en-US' })
  const badLang = await catchMsg(() => speechAudio8.toAudio8Language('fr', 'en'))
  const badDelay = await catchMsg(() => speechAudio8.assertTargetDelay(300))
  out.speechAudio8 = { tr, firstMsgType: sent[0]?.type, badLang, badDelay }
}

// 14. ai-speech-confucius4
{
  const wav = makeWav([0, 1000, -1000, 500], 16000)
  const p = speechConfucius4.createProvider({
    secretKey: 'sec-key',
    socketFactory: (_url, _headers, handlers) => {
      queueMicrotask(() => handlers.onOpen())
      return {
        send: (data) => {
          if (data === speechConfucius4.CONFUCIUS4_EOS) {
            queueMicrotask(() => {
              handlers.onMessage(JSON.stringify({ msg: { text: 'ni hao' } }))
              handlers.onMessage(JSON.stringify({ msg: { reset: true } }))
              handlers.onClose(1000, '')
            })
          }
        },
        close: () => {},
      }
    },
  })
  const tr = await p.transcribe({ audio: wav })
  const badKeyErr = await catchMsg(() =>
    speechConfucius4.createProvider({ secretKey: '' }).transcribe({ audio: wav }),
  )
  out.speechConfucius4 = { tr, badKeyErr }
}

// 15. ai-speech-llm
{
  const fakeAi = {
    name: 'fake-speech',
    async *chat() {
      yield { type: 'text', content: 'speaker_0: Hello there\nspeaker_1: Hi!' }
      yield { type: 'done' }
    },
  }
  const p = speechLlm.createProvider({ ai: fakeAi })
  const tr = await p.transcribe({
    audio: Buffer.from('abc'),
    filename: 'clip.mp3',
    diarize: true,
    language: 'en',
  })
  const badFmt = await catchMsg(() =>
    p.transcribe({ audio: Buffer.from('abc'), responseFormat: 'srt' }),
  )
  out.speechLlm = {
    tr,
    badFmt,
    mediaType: speechLlm.audioMediaType('voice.m4a'),
    sysPrompt: speechLlm.systemPrompt({ diarize: true, maxSpeakers: 2 }),
  }
}

// 16. ai-speech-nemo-speech
{
  const wav = makeWav([0, 1000, -1000, 500], 16000)
  const res = await withServer(
    (req, res) => {
      if (req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            text: 'hello world',
            words: [
              { word: 'hello', start: 0, end: 0.5, speaker: 0 },
              { word: 'world', start: 0.5, end: 1.0, speaker: '0' },
            ],
          }),
        )
      } else if (req.url === '/v1/audio/diarizations') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            segments: [
              { start: 1.0, end: 2.0, speaker: 1 },
              { start: 0.0, end: 1.0, speaker: 0 },
            ],
          }),
        )
      } else {
        res.writeHead(404)
        res.end()
      }
    },
    async (baseUrl) => {
      const p = speechNemo.createProvider({ baseUrl })
      const tr = await p.transcribe({ audio: wav, diarize: true })
      const dia = await p.diarize({ audio: wav })
      const badMax = await catchMsg(() => p.diarize({ audio: wav, maxSpeakers: 12 }))
      return { tr, dia, badMax, spLabel: speechNemo.speakerLabel('speaker_3') }
    },
  )
  out.speechNemo = res
}

// 17. ai-speech-whistle
{
  const wav = makeWav([0, 16384, -16384, 8192], 16000)
  const decodedObj = speechWhistle.decodeWavToMono16k(wav)
  const decoded = Array.from(decodedObj.samples ?? decodedObj)
  const notWav = await catchMsg(() => speechWhistle.decodeWavToMono16k(Buffer.from('not a wav')))
  const badLang = await catchMsg(() =>
    speechWhistle.createProvider({ defaultLanguage: 'ja' }).transcribe({ audio: wav }),
  )
  const pairErr = await catchMsg(() =>
    speechWhistle.createProvider({ enginePath: '/tmp/a.js' }).transcribe({ audio: wav }),
  )
  out.speechWhistle = {
    languages: speechWhistle.WHISTLE_LANGUAGES,
    keywords: speechWhistle.normalizeKeywords(['foo ', ' bar', '']),
    decodedLen: decoded.length,
    decodedFirst: decoded[1],
    notWav,
    badLang,
    pairErr,
  }
}

// 18. ai-embeddings-embeddinggemma
{
  const vec = Array.from({ length: 768 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0))
  const trunc = embGemma.truncateEmbedding(vec, 128)
  const badDim = await catchMsg(() => embGemma.createProvider({ dimensions: 300 }))
  const badTask = await catchMsg(() => embGemma.createProvider({ task: 'nope' }))
  const badVideo = await catchMsg(() => embGemma.createProvider({ modalities: ['text', 'video'] }))
  out.embGemma = {
    queryPrefix: embGemma.applyTaskPrefix('elixir beams', 'search', 'query'),
    docPrefix: embGemma.applyTaskPrefix('elixir beams', 'search', 'document'),
    symPrefix: embGemma.applyTaskPrefix('elixir beams', 'clustering', 'document'),
    alreadyPrefixed: embGemma.applyTaskPrefix('task: custom | query: x', 'search', 'query'),
    truncLen: trunc.length,
    truncHead: [trunc[0], trunc[1]],
    badDim,
    badTask,
    badVideo,
  }
}

// 19. ai-embeddings-local
{
  const p = embLocal.createProvider({ model: 'Xenova/bge-small-en-v1.5' })
  const emptyRes = await p.embed({ input: [] })
  const emptyDocs = await p.embedDocuments([])
  await p.close()
  const closedErr = await catchMsg(() => p.embed({ input: 'hi' }))
  out.embLocal = { name: p.name, emptyRes, emptyDocs, closedErr }
}

// 20. ai-translation-amazon
{
  const masked = trAmazon.maskText('Hello {{0}} and Molecule!', ['Molecule'])
  const unmasked = trAmazon.unmaskText(masked.masked, masked.originals, masked.offset)
  const res = await withServer(
    (req, res, raw) => {
      const target = req.headers['x-amz-target']
      const body = JSON.parse(raw.toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' })
      if (target.endsWith('TranslateText')) {
        res.end(
          JSON.stringify({
            TranslatedText: 'Hallo ' + body.Text,
            SourceLanguageCode: 'en',
            TargetLanguageCode: body.TargetLanguageCode,
          }),
        )
      } else {
        res.end(JSON.stringify({ Languages: [{ LanguageCode: 'de', LanguageName: 'German' }] }))
      }
    },
    async (endpoint) => {
      const p = trAmazon.createProvider({
        credentials: {
          accessKeyId: 'test-access-key-00000',
          secretAccessKey: 'test-secret-key-00000',
        },
        region: 'us-east-1',
        endpoint,
      })
      const tr = await p.translate({ text: 'World', targetLang: 'de', protect: ['World'] })
      const langs = await p.getSupportedLanguages()
      const usage = await p.getUsage()
      const emptyErr = await catchMsg(() => p.translate({ text: '', targetLang: 'de' }))
      return {
        tr,
        langs,
        usage: {
          characterCount: usage.characterCount,
          infinite: usage.characterLimit === Infinity,
        },
        emptyErr,
      }
    },
  )
  out.trAmazon = { masked, unmasked, ...res }
}

// 21. ai-translation-bergamot
{
  const sampleRecs = [
    {
      fromLang: 'en',
      toLang: 'de',
      version: '1.0',
      fileType: 'model',
      filter_expression: "env.channel == 'release'",
    },
    { fromLang: 'en', toLang: 'de', version: '1.0', fileType: 'lex', filter_expression: '' },
    { fromLang: 'en', toLang: 'de', version: '1.0', fileType: 'vocab', filter_expression: '' },
    { fromLang: 'en', toLang: 'de', version: '1.2', fileType: 'model', filter_expression: '' },
    { fromLang: 'en', toLang: 'de', version: '1.2', fileType: 'lex', filter_expression: '' },
    { fromLang: 'en', toLang: 'de', version: '1.2', fileType: 'vocab', filter_expression: '' },
  ]
  const sel = trBergamot.selectModelSet(sampleRecs, 'en', 'de')
  const spans = trBergamot.findProtected('Hi Molecule!', ['Molecule'])
  const masked = trBergamot.maskTokens('Hi Molecule!', ['Molecule'])
  const unmasked = trBergamot.unmaskTokens(masked, spans)
  out.trBergamot = {
    langs: [
      trBergamot.toBergamotLanguage('zh-CN'),
      trBergamot.toBergamotLanguage('zh-TW'),
      trBergamot.toBergamotLanguage('no'),
      trBergamot.toBergamotLanguage('en-US'),
    ],
    matches: [
      trBergamot.matchesServer("env.channel == 'release'"),
      trBergamot.matchesServer("env.channel == 'nightly'"),
    ],
    selectedVersion: sel?.version,
    masked: { masked, originals: spans.map((s) => s.text) },
    unmasked,
    intact: trBergamot.tokensIntact(masked, spans.length),
  }
}

// 22. ai-translation-madlad
{
  const res = await withServer(
    (req, res, raw) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/languages') {
        res.end(JSON.stringify({ languages: ['en', 'de', 'zh', 'zh_Hant', 'no'] }))
      } else if (req.url === '/translate') {
        const body = JSON.parse(raw.toString('utf8'))
        res.end(JSON.stringify({ translations: body.texts.map((t) => 'TR:' + t) }))
      }
    },
    async (baseUrl) => {
      const p = trMadlad.createProvider({ baseUrl })
      const tr = await p.translate({
        text: 'Hello Molecule',
        targetLang: 'de',
        protect: ['Molecule'],
      })
      const langs = await p.getSupportedLanguages()
      const badLang = await catchMsg(() => p.translate({ text: 'hi', targetLang: 'zz' }))
      return {
        tr,
        langs,
        badLang,
        normLangs: [
          trMadlad.toMadladLanguage('zh-CN'),
          trMadlad.toMadladLanguage('zh-TW'),
          trMadlad.toMadladLanguage('nb'),
        ],
      }
    },
  )
  out.trMadlad = res
}

// 23. ai-vector-store-pinecone
{
  // Verify pure error behavior + package export shape; live REST wire contract tested against local Plug server
  const missingKeyErr = await catchMsg(() => {
    const prev = process.env.PINECONE_API_KEY
    delete process.env.PINECONE_API_KEY
    try {
      return vecPinecone.createProvider({})
    } finally {
      if (prev !== undefined) process.env.PINECONE_API_KEY = prev
    }
  })
  const p = vecPinecone.createProvider({ apiKey: 'pc-test-key' })
  out.vecPinecone = { name: p.name, missingKeyErr }
}

// 24. ocr-teleocr
{
  const fakeAi = {
    name: 'fake-ocr',
    async *chat() {
      yield { type: 'text', content: 'Hello OCR' }
      yield { type: 'done', usage: { inputTokens: 5, outputTokens: 10 } }
    },
  }
  const p = ocrTeleocr.createProvider({ ai: fakeAi })
  const rec = await p.recognize({ data: Buffer.from('img'), mimeType: 'image/png' })
  const otslHtml = ocrTeleocr.convertOtslToHtml('<fcel>A<lcel><nl><fcel>B<fcel>C')
  const formula = ocrTeleocr.formatFormula('\\[ x^2 + y^2 \\]')
  out.ocrTeleocr = {
    rec,
    otslHtml,
    formula,
    prompts: ocrTeleocr.TELEOCR_PROMPTS,
  }
}

// 25. ocr-tesseract
{
  const p = ocrTesseract.createProvider()
  const badLang = await catchMsg(() =>
    p.recognize({ data: Buffer.from('x'), mimeType: 'image/png' }, { language: '../etc/passwd' }),
  )
  await p.dispose()
  out.ocrTesseract = { name: p.name, badLang }
}

// 26. ocr-textract
{
  const res = await withServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' })
      res.end(
        JSON.stringify({
          Blocks: [
            { BlockType: 'PAGE' },
            { BlockType: 'LINE', Text: 'First line', Confidence: 98.0 },
            { BlockType: 'LINE', Text: 'Second line', Confidence: 92.0 },
            { BlockType: 'WORD', Text: 'First', Confidence: 99.0 },
          ],
        }),
      )
    },
    async (endpoint) => {
      const p = ocrTextract.createProvider({
        credentials: {
          accessKeyId: 'test-access-key-00000',
          secretAccessKey: 'test-secret-key-00000',
        },
        region: 'us-east-1',
        endpoint,
      })
      const rec = await p.recognize({ data: Buffer.from('png'), mimeType: 'image/png' })
      const badMime = await catchMsg(() =>
        p.recognize({ data: Buffer.from('pdf'), mimeType: 'application/pdf' }),
      )
      const tooBig = await catchMsg(() =>
        p.recognize({ data: Buffer.alloc(5 * 1024 * 1024 + 1), mimeType: 'image/png' }),
      )
      return { rec, badMime, tooBig }
    },
  )
  out.ocrTextract = res
}

process.stdout.write(JSON.stringify(out))
