import * as audio8 from '@molecule/api-ai-speech-audio8'
import * as confucius4 from '@molecule/api-ai-speech-confucius4'
import * as llm from '@molecule/api-ai-speech-llm'
import * as nemo from '@molecule/api-ai-speech-nemo-speech'
import * as whistle from '@molecule/api-ai-speech-whistle'
import { decode } from './media-form.mjs'

function makeWav(sampleRate, samples, channels = 1, bits = 16, format = 1) {
  const bytesPer = bits / 8
  const dataBytes = samples.length * bytesPer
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
  v.setUint16(20, format, true)
  v.setUint16(22, channels, true)
  v.setUint32(24, sampleRate, true)
  v.setUint32(28, sampleRate * channels * bytesPer, true)
  v.setUint16(32, channels * bytesPer, true)
  v.setUint16(34, bits, true)
  w('data', 36)
  v.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i++) {
    const at = 44 + i * bytesPer
    if (format === 3) v.setFloat32(at, samples[i], true)
    else if (bits === 8) out[at] = samples[i]
    else if (bits === 16) v.setInt16(at, samples[i], true)
    else if (bits === 24) {
      const val = samples[i] < 0 ? samples[i] + 0x1000000 : samples[i]
      out[at] = val & 0xff
      out[at + 1] = (val >> 8) & 0xff
      out[at + 2] = (val >> 16) & 0xff
    } else v.setInt32(at, samples[i], true)
  }
  return Array.from(out)
}

function makeScriptedSocket(script, sent, meta) {
  return (url, headers, handlers) => {
    meta.push({ url, headers })
    let openCalled = false
    const trigger = (steps) => {
      for (const step of steps ?? []) {
        if (step.open && !openCalled) {
          openCalled = true
          handlers.onOpen()
        } else if (step.msg !== undefined) {
          handlers.onMessage(typeof step.msg === 'string' ? step.msg : JSON.stringify(step.msg))
        } else if (step.close !== undefined) {
          handlers.onClose(step.close, step.reason ?? '')
        } else if (step.error !== undefined) {
          handlers.onError(step.error)
        }
      }
    }
    queueMicrotask(() => trigger(script.onConnect))
    let sendIdx = 0
    return {
      send(data) {
        let entry
        if (typeof data === 'string') {
          try {
            const parsed = JSON.parse(data)
            if (typeof parsed.requestId === 'string') parsed.requestId = '<uuid>'
            entry = { kind: 'json', data: parsed }
          } catch {
            entry = { kind: 'text', data }
          }
        } else {
          entry = { kind: 'bin', length: data.length, head: Array.from(data.slice(0, 8)) }
        }
        sent.push(entry)
        trigger(script.onSend?.[sendIdx++])
      },
      close() {},
    }
  }
}

async function* chunks(list) {
  for (const item of list) yield new Uint8Array(item)
}

const wav16 = makeWav(16000, [0, 1000, -1000, 2000, -2000, 500])
const wav8Stereo = makeWav(8000, [1000, -1000, 2000, 0, 3000, 1000, -4000, 0], 2)
const pcm16 = [0, 0, 100, 0, 200, 0, 44, 1, 100, 2, 200, 3]
const traces = { audio8: [], confucius4: [], llm: [], nemo: [], whistle: [] }

// --- Audio8 ---
async function runAudio8(method, config, arg, script) {
  const sent = []
  const meta = []
  const socketFactory = makeScriptedSocket(script, sent, meta)
  const provider = audio8.createProvider({ ...config, socketFactory })
  const trace = { method, config, arg, script, sent, meta }
  try {
    if (method === 'transcribe') {
      trace.result = await provider.transcribe({ ...arg, audio: new Uint8Array(arg.audio) })
    } else {
      const events = []
      for await (const ev of provider.transcribeStream(chunks(arg.chunks), arg.params)) {
        events.push(ev)
      }
      trace.result = events
    }
  } catch (e) {
    trace.error = e.message
    if (e.status !== undefined) trace.status = e.status
  }
  traces.audio8.push(trace)
}

await runAudio8(
  'transcribe',
  { realtimeUrl: 'ws://audio8.test/v1/realtime', targetDelayMs: 480 },
  { audio: wav8Stereo, language: 'zh-CN', model: 'custom-audio8' },
  {
    onConnect: [{ open: true }],
    onSend: {
      2: [{ msg: { type: 'transcription.delta', delta: '你' } }],
      3: [{ msg: { type: 'transcription.done', text: '你好' } }],
    },
  },
)
await runAudio8(
  'transcribeStream',
  { realtimeUrl: 'ws://audio8.test/v1/realtime', chunkMs: 10 },
  { chunks: [pcm16.slice(0, 5), pcm16.slice(5)], params: { language: 'en-US', sampleRate: 16000 } },
  {
    onConnect: [{ open: true }],
    onSend: {
      2: [{ msg: { type: 'transcription.delta', delta: 'hi' } }],
      3: [{ msg: { type: 'transcription.done', text: 'hi there' } }],
    },
  },
)
await runAudio8(
  'transcribe',
  { realtimeUrl: 'ws://audio8.test/v1/realtime' },
  { audio: wav16 },
  {
    onConnect: [{ open: true }],
    onSend: { 3: [{ msg: { type: 'error', error: { message: 'overloaded' } } }] },
  },
)
await runAudio8(
  'transcribeStream',
  { realtimeUrl: 'ws://audio8.test/v1/realtime' },
  { chunks: [pcm16], params: {} },
  { onConnect: [{ open: true }], onSend: { 3: [{ close: 1011, reason: 'gone' }] } },
)
await runAudio8('transcribe', {}, { audio: [1, 2, 3, 4] }, {})
await runAudio8('transcribe', {}, { audio: wav16, language: 'fr' }, {})
await runAudio8('transcribe', { targetDelayMs: 300 }, { audio: wav16 }, {})

// --- Confucius4 ---
async function runConfucius(method, config, arg, script) {
  const sent = []
  const meta = []
  const socketFactory = makeScriptedSocket(script, sent, meta)
  const provider = confucius4.createProvider({ ...config, socketFactory })
  const trace = { method, config, arg, script, sent, meta }
  try {
    if (method === 'transcribe') {
      trace.result = await provider.transcribe({ ...arg, audio: new Uint8Array(arg.audio) })
    } else {
      const events = []
      for await (const ev of provider.transcribeStream(chunks(arg.chunks), arg.params)) {
        events.push(ev)
      }
      trace.result = events
    }
  } catch (e) {
    trace.error = e.message
    if (e.status !== undefined) trace.status = e.status
  }
  traces.confucius4.push(trace)
}

await runConfucius(
  'transcribe',
  { wsUrl: 'ws://conf4.test/asr', secretKey: 'sec-1', useVad: true, smooth: false },
  { audio: wav16, language: 'zhen', prompt: 'hotwords' },
  {
    onConnect: [{ open: true }],
    onSend: {
      1: [{ msg: { status: 'ok', msg: { text: 'hello ', reset: false } } }],
      2: [
        { msg: { status: 'ok', msg: { text: 'world', reset: true } } },
        { msg: { status: 'ok', msg: { text: '!' } } },
        { close: 1000 },
      ],
    },
  },
)
await runConfucius(
  'transcribe',
  { wsUrl: 'ws://conf4.test/asr', secretKey: 'bad' },
  { audio: wav16 },
  { onConnect: [{ open: true }], onSend: { 0: [{ close: 4401 }] } },
)
await runConfucius(
  'transcribeStream',
  { wsUrl: 'ws://conf4.test/asr', secretKey: 'sec-1' },
  { chunks: [pcm16], params: { sampleRate: 16000 } },
  { onConnect: [{ open: true }], onSend: { 1: [{ msg: { status: 'error' } }] } },
)
await runConfucius('transcribe', { wsUrl: 'ws://conf4.test/asr' }, { audio: wav16 }, {})
await runConfucius(
  'transcribe',
  { wsUrl: 'ws://conf4.test/asr', secretKey: 'sec-1' },
  { audio: wav16, prompt: 'a'.repeat(4001) },
  {},
)

// --- LLM Speech ---
async function runLlm(config, params, events) {
  const calls = []
  const ai = {
    async *chat(req) {
      calls.push(req)
      for (const ev of events) yield ev
    },
  }
  const provider = llm.createProvider({ ...config, ai })
  const trace = { config, params, events, calls }
  try {
    trace.result = await provider.transcribe({ ...params, audio: new Uint8Array(params.audio) })
  } catch (e) {
    trace.error = e.message
    if (e.errorKey !== undefined) trace.errorKey = e.errorKey
  }
  traces.llm.push(trace)
}

await runLlm(
  { model: 'audio-model', instructions: 'Keep acronyms.' },
  { audio: [1, 2, 3, 4], filename: 'memo.m4a', language: 'en', prompt: 'Molecule', temperature: 0 },
  [{ type: 'text', content: '```txt\nHello Molecule\n```' }],
)
await runLlm(
  {},
  { audio: [5, 6, 7], filename: 'clip.webm', diarize: true, maxSpeakers: 2 },
  [
    { type: 'text', content: '**Speaker_0**: Hi there.\ncontinued line\n' },
    { type: 'text', content: 'speaker 1: Hello back!' },
  ],
)
await runLlm({}, { audio: [1, 2], filename: 'clip.unknown', diarize: true }, [
  { type: 'text', content: 'plain without labels' },
])
await runLlm({}, { audio: [1, 2], responseFormat: 'srt' }, [])
await runLlm({}, { audio: [1, 2] }, [{ type: 'error', message: 'quota', errorKey: 'ai.quota' }])

// --- NeMo-Speech ---
async function runNemoHttp(method, config, arg, replies) {
  const calls = []
  globalThis.fetch = async (url, init) => {
    const [status, data] = replies[calls.length]
    calls.push([
      String(url),
      init.method,
      Object.fromEntries(new Headers(init.headers)),
      await decode(init.body),
    ])
    if (status === 0) throw new Error('ECONNREFUSED')
    const body = typeof data === 'string' ? data : JSON.stringify(data)
    return new Response(body, { status })
  }
  const provider = nemo.createProvider(config)
  const trace = { kind: 'http', method, config, arg, replies, calls }
  try {
    trace.result = await provider[method]({ ...arg, audio: new Uint8Array(arg.audio) })
  } catch (e) {
    trace.error = e.message
    if (e.status !== undefined) trace.status = e.status
    if (e.code !== undefined) trace.code = e.code
  }
  traces.nemo.push(trace)
}

await runNemoHttp(
  'transcribe',
  { baseUrl: 'https://nemo.test/v1/', apiKey: 'nk-1', defaultModel: 'nemotron' },
  { audio: wav16, language: 'en', diarize: true, maxSpeakers: 4 },
  [
    [
      200,
      {
        text: 'hello world bye',
        words: [
          { word: 'hello', start: 0, end: 0.4, speaker: 0 },
          { word: 'world', start: 0.4, end: 0.8, speaker: 'speaker_0' },
          { word: 'bye', start: 0.9, end: 1.2, speaker: '1' },
        ],
      },
    ],
  ],
)
await runNemoHttp(
  'transcribe',
  { baseUrl: 'https://nemo.test' },
  { audio: wav16, responseFormat: 'srt' },
  [[200, '1\n00:00:00,000 --> 00:00:01,000\nhi']],
)
await runNemoHttp(
  'diarize',
  { baseUrl: 'https://nemo.test' },
  { audio: wav16, maxSpeakers: 2 },
  [
    [
      200,
      {
        segments: [
          { start: 2.0, end: 3.0, speaker: '1' },
          { start: 0.5, end: 1.5, speaker: 0 },
          { start: 3.0, end: 3.5 },
        ],
      },
    ],
  ],
)
await runNemoHttp(
  'transcribe',
  { baseUrl: 'https://nemo.test' },
  { audio: wav16, diarize: true, responseFormat: 'text' },
  [],
)
await runNemoHttp('diarize', { baseUrl: 'https://nemo.test' }, { audio: wav16, maxSpeakers: 9 }, [])
await runNemoHttp(
  'transcribe',
  { baseUrl: 'https://nemo.test' },
  { audio: wav16 },
  [[400, { error: { message: 'bad wav', type: 'invalid_request_error' } }]],
)
await runNemoHttp('transcribe', { baseUrl: 'https://nemo.test' }, { audio: wav16 }, [[0, '']])

{
  const sent = []
  const meta = []
  const script = {
    onConnect: [{ open: true }, { msg: { type: 'session.created' } }],
    onSend: {
      1: [
        { msg: { type: 'conversation.item.input_audio_transcription.delta', delta: 'hel' } },
      ],
      2: [
        {
          msg: {
            type: 'conversation.item.input_audio_transcription.completed',
            transcript: 'hello',
            words: [{ word: 'hello', start: 0, end: 0.5, speaker: 0 }],
          },
        },
      ],
    },
  }
  const config = {
    baseUrl: 'https://nemo.test',
    apiKey: 'nk-2',
    sessionUpdate: { diarization: true },
  }
  const provider = nemo.createProvider({ ...config, socketFactory: makeScriptedSocket(script, sent, meta) })
  const events = []
  for await (const ev of provider.transcribeStream(chunks([pcm16]), { sampleRate: 16000 })) {
    events.push(ev)
  }
  traces.nemo.push({ kind: 'stream', config, chunks: [pcm16], params: { sampleRate: 16000 }, script, sent, meta, result: events })
}

// --- Whistle ---
const FAKE_NEEDLE_GLUE = `
var createNeedle = async function () {
  var bump = 16
  var lastJson = ''
  var mod = {
    HEAPU8: new Uint8Array(16 * 1024 * 1024),
    _malloc: function (n) { var p = bump; bump += n; return p },
    _free: function () {},
    _needle_load: function () { return 0 },
    _needle_models: function () { return 2 },
    _needle_last_error: function () { return 0 },
    UTF8ToString: function () { return lastJson },
    ccall: function (name, _r, _t, args) {
      var h = globalThis.__whistleRef
      if (name === 'needle_transcribe') {
        h.calls.push({ name: name, len: args[1], lang: args[2], kw: args[3], wt: args[4] })
      } else if (name === 'needle_stream_transcribe_process') {
        h.calls.push({ name: name, len: args[1], lang: args[2], kw: args[3] })
      } else {
        h.calls.push({ name: name })
      }
      lastJson = JSON.stringify(h.replies.shift())
      return 1
    },
  }
  return mod
}
`
const whistleWav16 = makeWav(16000, Array.from({ length: 160 }, (_, i) => i * 50))
const whistleWav24 = makeWav(8000, [0, 1000000, -1000000, 500000], 1, 24, 1)
const whistleWavFloat = makeWav(16000, [0.25, -0.5, 0.75, 0.0], 2, 32, 3)

const wavCases = [
  ['ok16', whistleWav16],
  ['ok24', whistleWav24],
  ['okFloat', whistleWavFloat],
  ['notRiff', [1, 2, 3]],
  ['notWave', [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20]],
  ['mulaw', makeWav(16000, [0, 1], 1, 16, 7)],
  ['badRate', makeWav(1000, [0, 1], 1, 16, 1)],
]
const wavResults = wavCases.map(([label, bytes]) => {
  try {
    const d = whistle.decodeWavToMono16k(new Uint8Array(bytes))
    return {
      label,
      bytes,
      result: {
        length: d.samples.length,
        head: Array.from(d.samples.slice(0, 6)),
        sampleRate: d.sampleRate,
        duration: d.duration,
        sourceSampleRate: d.sourceSampleRate,
      },
    }
  } catch (e) {
    return { label, bytes, error: e.message, code: e.code }
  }
})

let whistleCounter = 0
async function runWhistle(method, config, arg, replies) {
  const id = ++whistleCounter
  globalThis.__whistleRef = { calls: [], replies: structuredClone(replies) }
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith('needle.js')) return new Response(FAKE_NEEDLE_GLUE)
    if (u.endsWith('needle.wasm')) return new Response(new Uint8Array(16))
    return new Response(new Uint8Array(16))
  }
  const fullConfig = {
    engineUrl: `https://whistle-${id}.test/needle.js`,
    weightsUrl: `https://whistle-${id}.test/whistle.cact`,
    ...config,
  }
  const provider = whistle.createProvider(fullConfig)
  const trace = { method, config, arg, replies }
  try {
    if (method === 'transcribe') {
      trace.result = await provider.transcribe({ ...arg, audio: new Uint8Array(arg.audio) })
    } else {
      const events = []
      for await (const ev of provider.transcribeStream(chunks(arg.chunks), arg.params)) {
        events.push(ev)
      }
      trace.result = events
    }
  } catch (e) {
    trace.error = e.message
    if (e.code !== undefined) trace.code = e.code
  }
  trace.engineCalls = globalThis.__whistleRef.calls
  traces.whistle.push(trace)
}

await runWhistle(
  'transcribe',
  { defaultKeywords: ['Acme', 'vialoh'] },
  { audio: whistleWav16, language: 'de-DE', timestampGranularity: 'word' },
  [
    {
      text: ' hallo welt ',
      language: 'de',
      ttft_ms: 10,
      decode_tps: 100,
      words: [
        { word: 'hallo', start: 0, end: 0.4, probability: 0.9 },
        { word: 'welt', start: 0.4, end: 0.8, probability: 0.8 },
      ],
    },
  ],
)
await runWhistle('transcribe', {}, { audio: whistleWav16, language: 'ja' }, [])
await runWhistle('transcribe', { enginePath: '/only-engine.js' }, { audio: whistleWav16 }, [])
await runWhistle(
  'transcribeStream',
  {},
  { chunks: [Array(32001).fill(0), Array(15999).fill(0)], params: { sampleRate: 16000, prompt: 'foo' } },
  [
    { text: 'hello', words: [], pending: 'wor', language: 'en', received: 1, pass_ms: 10 },
    { text: 'world', words: [], pending: '', language: 'en', received: 1.5, pass_ms: 10 },
    { text: 'done', words: [], pending: '', language: 'en', received: 1.5, pass_ms: 10 },
  ],
)
await runWhistle('transcribeStream', {}, { chunks: [], params: { sampleRate: 0 } }, [])

traces.whistleWav = wavResults
console.log(JSON.stringify(traces))
