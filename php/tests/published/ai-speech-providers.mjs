import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createProvider as createOpenAI } from '@molecule/api-ai-speech-openai'
import { createProvider as createElevenLabs } from '@molecule/api-ai-speech-elevenlabs'
import {
  createProvider as createAudio8,
  toAudio8Language,
  assertTargetDelay,
  encodeWav,
} from '@molecule/api-ai-speech-audio8'
import {
  createProvider as createConfucius4,
  CONFUCIUS4_EOS,
  MAX_SYSTEM_PROMPT_CHARS,
  CLOSE_BAD_SECRET_KEY,
} from '@molecule/api-ai-speech-confucius4'
import {
  createProvider as createNemo,
  speakerLabel,
  segmentsFromWords,
  MAX_DIARIZATION_SPEAKERS,
} from '@molecule/api-ai-speech-nemo-speech'
import {
  createProvider as createWhistle,
  normalizeKeywords,
  WHISTLE_SAMPLE_RATE,
  WHISTLE_MAX_CLIP_SECONDS,
} from '@molecule/api-ai-speech-whistle'

const realSetTimeout = globalThis.setTimeout

const norm = (val) => {
  if (val === null || val === undefined) return val
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return { __b64__: Buffer.from(val).toString('base64') }
  }
  if (Array.isArray(val)) return val.map(norm)
  if (typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) out[k] = norm(v)
    }
    return out
  }
  return val
}

const serializeBody = async (body) => {
  if (body == null) return { kind: 'none', value: null }
  if (typeof body === 'string') {
    try {
      return { kind: 'json', value: JSON.parse(body) }
    } catch {
      return { kind: 'text', value: body }
    }
  }
  if (body instanceof FormData) {
    const entries = []
    for (const [name, val] of body.entries()) {
      if (typeof val === 'string') {
        entries.push({ name, value: val })
      } else {
        const buf = Buffer.from(await val.arrayBuffer())
        entries.push({
          name,
          filename: val.name ?? null,
          type: val.type || null,
          b64: buf.toString('base64'),
        })
      }
    }
    return { kind: 'multipart', value: entries }
  }
  return { kind: 'other', value: String(body) }
}

const runHttp = async (replies, fn) => {
  const requests = []
  const delays = []
  const queue = [...replies]
  globalThis.setTimeout = (cb, ms, ...args) => {
    if (typeof ms === 'number' && ms >= 65000) {
      const t = realSetTimeout(cb, ms, ...args)
      if (t && typeof t.unref === 'function') t.unref()
      return t
    }
    if (typeof ms === 'number' && ms > 0) delays.push(ms)
    return realSetTimeout(cb, 0, ...args)
  }
  globalThis.fetch = async (url, init = {}) => {
    const headersObj =
      init.headers instanceof Headers
        ? Object.fromEntries(init.headers.entries())
        : { ...(init.headers ?? {}) }
    const body = await serializeBody(init.body)
    requests.push({
      url: String(url),
      method: (init.method ?? 'GET').toUpperCase(),
      headers: headersObj,
      body,
    })
    const rep = queue.shift()
    if (!rep) throw new Error('No mock reply')
    const rawBody =
      rep.b64 !== undefined
        ? Buffer.from(rep.b64, 'base64')
        : rep.raw !== undefined
          ? rep.raw
          : JSON.stringify(rep.json ?? {})
    return new Response(rawBody, {
      status: rep.status ?? 200,
      headers: rep.headers ?? { 'content-type': 'application/json' },
    })
  }
  try {
    const value = await fn()
    return { ok: true, value: norm(value), requests, delays }
  } catch (e) {
    return { ok: false, message: e.message, status: e.status ?? null, requests, delays }
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

const captureError = async (fn) => {
  try {
    return { ok: true, value: norm(await fn()) }
  } catch (e) {
    return { ok: false, message: e.message, status: e.status ?? null }
  }
}

async function* asAsync(chunks) {
  for (const c of chunks) yield c
}

const makeSamples = (numSamples) => {
  const arr = new Int16Array(numSamples)
  for (let i = 0; i < numSamples; i++) {
    arr[i] = ((i * 97) % 16000) - 8000
  }
  return arr
}

const makePcm16 = (numSamples) => {
  const samples = makeSamples(numSamples)
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
}

const sampleWav16k = Buffer.from(encodeWav(makeSamples(3200), 16000))
const fakeSocketFactory = (script) => {
  const sent = []
  let connectedUrl = null
  let connectedHeaders = null
  const factory = (url, headers, handlers) => {
    connectedUrl = url
    connectedHeaders = headers
    queueMicrotask(() => {
      handlers.onOpen()
      for (const f of script.onOpenFrames ?? []) {
        handlers.onMessage(typeof f === 'string' ? f : JSON.stringify(f))
      }
    })
    return {
      send(data) {
        if (typeof data === 'string') {
          sent.push({ kind: 'text', value: data })
        } else {
          sent.push({ kind: 'binary', b64: Buffer.from(data).toString('base64') })
        }
        if (script.triggerOnSend && script.triggerOnSend(data)) {
          queueMicrotask(() => {
            for (const f of script.frames ?? []) {
              handlers.onMessage(typeof f === 'string' ? f : JSON.stringify(f))
            }
            if (script.closeCode !== undefined) {
              handlers.onClose(script.closeCode, script.closeReason ?? '')
            }
          })
        }
      },
      close() {},
    }
  }
  return {
    factory,
    meta: () => ({ url: connectedUrl, headers: connectedHeaders, sent }),
  }
}

const out = {}

// 1. OpenAI Speech
{
  const p = createOpenAI({
    apiKey: 'sk-speech-test',
    baseUrl: 'https://openai.speech.test',
  })
  const synthDefault = await runHttp(
    [
      { status: 429, headers: { 'retry-after': '2' }, raw: 'slow down' },
      {
        status: 200,
        b64: Buffer.from('ID3mp3data').toString('base64'),
        headers: { 'content-type': 'audio/mpeg' },
      },
    ],
    () =>
      p.synthesize({
        input: 'Hello speech',
        voice: 'nova',
        responseFormat: 'wav',
        speed: 1.25,
        instructions: 'Cheerful tone',
      }),
  )
  const synthErr = await runHttp(
    [{ status: 400, json: { error: { message: 'Invalid voice' } } }],
    () => p.synthesize({ input: 'oops' }),
  )
  const transcribeVerbose = await runHttp(
    [
      {
        status: 200,
        json: {
          text: 'Hello world',
          language: 'en',
          duration: 1.5,
          segments: [{ id: 0, start: 0, end: 1.5, text: 'Hello world' }],
          words: [
            { word: 'Hello', start: 0, end: 0.7 },
            { word: 'world', start: 0.8, end: 1.5 },
          ],
        },
      },
    ],
    () =>
      p.transcribe({
        audio: Buffer.from('RIFFtest'),
        filename: 'clip.wav',
        language: 'en',
        prompt: 'molecule',
        temperature: 0.2,
        timestampGranularity: 'both',
      }),
  )
  const transcribeText = await runHttp(
    [{ status: 200, raw: 'Plain text output', headers: { 'content-type': 'text/plain' } }],
    () =>
      p.transcribe({
        audio: Buffer.from('RIFFtest'),
        responseFormat: 'text',
      }),
  )
  const translateVerbose = await runHttp(
    [
      {
        status: 200,
        json: {
          text: 'Translated text',
          language: 'fr',
          duration: 2.0,
          segments: [{ id: 0, start: 0, end: 2.0, text: 'Translated text' }],
        },
      },
    ],
    () =>
      p.translate({
        audio: Buffer.from('RIFFfr'),
        filename: 'fr.wav',
        prompt: 'French context',
        temperature: 0.1,
      }),
  )
  const translateSrt = await runHttp(
    [
      {
        status: 200,
        raw: '1\n00:00:00,000 --> 00:00:01,000\nHi\n',
        headers: { 'content-type': 'text/plain' },
      },
    ],
    () => p.translate({ audio: Buffer.from('RIFFfr'), responseFormat: 'srt' }),
  )

  out.openai = {
    name: p.name,
    synthDefault,
    synthErr,
    transcribeVerbose,
    transcribeText,
    translateVerbose,
    translateSrt,
  }
}

// 2. ElevenLabs Speech
{
  const p = createElevenLabs({
    apiKey: 'el-key-1',
    baseUrl: 'https://eleven.test',
  })
  const synth = await runHttp(
    [
      { status: 503, raw: 'busy' },
      {
        status: 200,
        b64: Buffer.from('pcm-audio-bytes').toString('base64'),
        headers: { 'content-type': 'audio/pcm' },
      },
    ],
    () =>
      p.synthesizeSpeech({
        text: 'Welcome aboard',
        voiceId: 'voice/abc',
        outputFormat: 'pcm_16000',
        stability: 0.6,
        similarityBoost: 0.8,
        style: 0.3,
        useSpeakerBoost: true,
        speed: 1.1,
        languageCode: 'en',
      }),
  )
  const synthStream = await runHttp(
    [{ status: 200, b64: Buffer.from('streamed-mp3-payload').toString('base64') }],
    async () => {
      const chunks = []
      for await (const c of p.synthesizeStream({ text: 'Stream me' })) {
        chunks.push(Buffer.from(c))
      }
      return Buffer.concat(chunks)
    },
  )
  const voices = await runHttp(
    [
      {
        status: 200,
        json: {
          voices: [
            {
              voice_id: 'v1',
              name: 'Rachel',
              category: 'premade',
              labels: { accent: 'american' },
              preview_url: 'https://eleven.test/rachel.mp3',
            },
          ],
        },
      },
    ],
    () => p.listVoices(),
  )
  const err = await runHttp(
    [{ status: 401, json: { detail: { message: 'Invalid xi-api-key' } } }],
    () => p.listVoices(),
  )
  out.elevenlabs = { name: p.name, synth, synthStream, voices, err }
}

// 3. Audio8 Speech
{
  const okSock = fakeSocketFactory({
    triggerOnSend: (d) => typeof d === 'string' && d.includes('"final":true'),
    frames: [
      { type: 'transcription.delta', delta: 'Hello' },
      { type: 'transcription.delta', delta: ' world' },
      { type: 'transcription.done', text: 'Hello world' },
    ],
  })
  const pOk = createAudio8({
    realtimeUrl: 'ws://audio8.test/v1/realtime',
    targetDelayMs: 480,
    socketFactory: okSock.factory,
  })
  const transcribeOk = await pOk.transcribe({
    audio: sampleWav16k,
    language: 'en-US',
    model: 'audio8-custom',
  })

  const errSock = fakeSocketFactory({
    triggerOnSend: (d) => typeof d === 'string' && d.includes('"final":true'),
    frames: [{ type: 'error', error: { message: 'GPU busy' } }],
  })
  const pErr = createAudio8({
    realtimeUrl: 'ws://audio8.test/v1/realtime',
    socketFactory: errSock.factory,
  })
  const streamErr = []
  for await (const ev of pErr.transcribeStream(asAsync([makePcm16(1600)]), { language: 'zh-CN' })) {
    streamErr.push(ev)
  }

  const closeSock = fakeSocketFactory({
    triggerOnSend: (d) => typeof d === 'string' && d.includes('"final":true'),
    frames: [],
    closeCode: 1000,
  })
  const pClose = createAudio8({ socketFactory: closeSock.factory })
  const streamEarlyClose = []
  for await (const ev of pClose.transcribeStream(asAsync([makePcm16(1600)]))) {
    streamEarlyClose.push(ev)
  }

  out.audio8 = {
    name: pOk.name,
    streamingAppendOnly: pOk.streamingAppendOnly,
    langZh: toAudio8Language('zh-CN', 'en'),
    langFallback: toAudio8Language(undefined, 'en'),
    langBad: await captureError(() => toAudio8Language('fr', 'en')),
    delayOk: assertTargetDelay(480),
    delayBad: await captureError(() => assertTargetDelay(300)),
    transcribeOk,
    okMeta: okSock.meta(),
    streamErr,
    streamEarlyClose,
  }
}

// 4. Confucius4 Speech
{
  const okSock = fakeSocketFactory({
    triggerOnSend: (d) => d === CONFUCIUS4_EOS,
    frames: [
      { status: 'ok', msg: { text: 'Hello ' } },
      { status: 'ok', msg: { text: 'one', reset: true } },
      { status: 'ok', msg: { text: 'Two' } },
    ],
    closeCode: 1000,
  })
  const pOk = createConfucius4({
    wsUrl: 'ws://confucius.test/asr',
    secretKey: 'sec-123',
    useVad: true,
    mode: 'fast',
    smooth: 2,
    socketFactory: okSock.factory,
  })
  const transcribeOk = await pOk.transcribe({ audio: sampleWav16k, language: 'en', prompt: 'hint' })

  const okStreamSock = fakeSocketFactory({
    triggerOnSend: (d) => d === CONFUCIUS4_EOS,
    frames: [
      { status: 'ok', msg: { text: 'SegA', reset: true } },
      { status: 'ok', msg: { text: 'SegB' } },
    ],
    closeCode: 1000,
  })
  const pStream = createConfucius4({
    wsUrl: 'ws://confucius.test/asr',
    secretKey: 'sec-123',
    socketFactory: okStreamSock.factory,
  })
  const streamEvents = []
  for await (const ev of pStream.transcribeStream(asAsync([makePcm16(2560)]))) {
    streamEvents.push(ev)
  }

  const badKeySock = fakeSocketFactory({
    triggerOnSend: (d) => d === CONFUCIUS4_EOS,
    frames: [],
    closeCode: CLOSE_BAD_SECRET_KEY,
    closeReason: 'invalid key',
  })
  const pBadKey = createConfucius4({
    secretKey: 'wrong',
    socketFactory: badKeySock.factory,
  })
  const badKeyEvents = []
  for await (const ev of pBadKey.transcribeStream(asAsync([makePcm16(1600)]))) {
    badKeyEvents.push(ev)
  }

  const missingKeyErr = await captureError(async () => {
    const p = createConfucius4({ socketFactory: okSock.factory })
    for await (const _ of p.transcribeStream(asAsync([makePcm16(160)]))) {
      // noop
    }
  })
  const longPromptErr = await captureError(async () => {
    for await (const _ of pOk.transcribeStream(asAsync([makePcm16(160)]), {
      prompt: 'a'.repeat(MAX_SYSTEM_PROMPT_CHARS + 1),
    })) {
      // noop
    }
  })

  const okMeta = okSock.meta()
  const headerParsed = JSON.parse(okMeta.sent[0].value)
  delete headerParsed.requestId

  out.confucius4 = {
    name: pOk.name,
    streamingAppendOnly: pOk.streamingAppendOnly,
    transcribeOk,
    headerParsed,
    sentKinds: okMeta.sent.map((s) => s.kind),
    lastSent: okMeta.sent[okMeta.sent.length - 1],
    streamEvents,
    badKeyEvents,
    missingKeyErr,
    longPromptErr,
  }
}

// 5. NeMo-Speech
{
  const wsSock = fakeSocketFactory({
    onOpenFrames: [{ type: 'session.created' }],
    triggerOnSend: (d) => typeof d === 'string' && d.includes('input_audio_buffer.commit'),
    frames: [
      { type: 'conversation.item.input_audio_transcription.delta', delta: 'Hi' },
      {
        type: 'conversation.item.input_audio_transcription.completed',
        transcript: 'Hi there',
        words: [
          { word: 'Hi', start: 0, end: 0.2, speaker: 0 },
          { word: 'there', start: 0.2, end: 0.5, speaker: 'SPEAKER_1' },
        ],
      },
    ],
    closeCode: 1000,
  })
  const p = createNemo({
    baseUrl: 'http://nemo.test:8080/v1/',
    apiKey: 'nemo-tok',
    socketFactory: wsSock.factory,
  })

  const transcribeDiarized = await runHttp(
    [
      {
        status: 200,
        json: {
          text: 'Hello there friend',
          words: [
            { word: 'Hello', start: 0, end: 0.3, speaker: 0 },
            { word: 'there', start: 0.3, end: 0.6, speaker: 'speaker_0' },
            { word: 'friend', start: 0.7, end: 1.0, speaker: 'SPEAKER_1' },
          ],
        },
      },
    ],
    () =>
      p.transcribe({
        audio: sampleWav16k,
        model: 'parakeet',
        language: 'en',
        diarize: true,
        maxSpeakers: 4,
      }),
  )
  const transcribeText = await runHttp(
    [{ status: 200, raw: 'Simple transcript', headers: { 'content-type': 'text/plain' } }],
    () => p.transcribe({ audio: sampleWav16k, responseFormat: 'text' }),
  )
  const diarizeErrFormat = await captureError(() =>
    p.transcribe({ audio: sampleWav16k, responseFormat: 'text', diarize: true }),
  )
  const maxSpeakersErr = await captureError(() =>
    p.diarize({ audio: sampleWav16k, maxSpeakers: MAX_DIARIZATION_SPEAKERS + 1 }),
  )
  const diarizeOk = await runHttp(
    [
      {
        status: 200,
        json: {
          segments: [
            { start: 2.0, end: 3.5, speaker: 'SPEAKER_1' },
            { start: 0.0, end: 1.5, speaker: 0 },
          ],
        },
      },
    ],
    () => p.diarize({ audio: sampleWav16k, maxSpeakers: 2 }),
  )
  const httpErr = await runHttp(
    [{ status: 500, json: { error: { message: 'Model crashed' } } }],
    () => p.diarize({ audio: sampleWav16k }),
  )
  const streamEvents = []
  for await (const ev of p.transcribeStream(asAsync([makePcm16(3200)]))) {
    streamEvents.push(ev)
  }

  out.nemo = {
    name: p.name,
    streamingAppendOnly: p.streamingAppendOnly,
    speakerLabels: [
      speakerLabel(0),
      speakerLabel('SPEAKER_2'),
      speakerLabel('Alice'),
      speakerLabel(null),
    ],
    segmentsFromNoSpeaker: segmentsFromWords([{ word: 'a', start: 0, end: 1 }]),
    transcribeDiarized,
    transcribeText,
    diarizeErrFormat,
    maxSpeakersErr,
    diarizeOk,
    httpErr,
    streamEvents,
    wsMeta: wsSock.meta(),
  }
}

// 6. Whistle Speech (real loadWhistleEngine with local fake needle.js glue)
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whistle-test-'))
  try {
    const gluePath = path.join(tmpDir, 'needle.js')
    const wasmPath = path.join(tmpDir, 'needle.wasm')
    const weightsPath = path.join(tmpDir, 'whistle.cact')

    const fakeGlue = `
function createNeedle() {
  const heap = new Uint8Array(16 * 1024 * 1024);
  let nextPtr = 64;
  let lastJson = '';
  let callIndex = 0;
  let streamPass = 0;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return Promise.resolve({
    HEAPU8: heap,
    _malloc(bytes) {
      const aligned = (nextPtr + 7) & ~7;
      nextPtr = aligned + bytes;
      return aligned;
    },
    _free() {},
    _needle_load() { return 0; },
    _needle_models() { return 2; },
    _needle_last_error() { return 0; },
    UTF8ToString(ptr) {
      let end = ptr;
      while (heap[end] !== 0 && end < heap.length) end++;
      return dec.decode(heap.subarray(ptr, end));
    },
    ccall(ident, _ret, _argTypes, args) {
      let outPtr = 0;
      let payload = {};
      if (ident === 'needle_transcribe') {
        const [, len, lang, keywords, wantWords, oPtr] = args;
        outPtr = oPtr;
        callIndex++;
        payload = {
          text: 'win' + callIndex + ':' + len + ':' + (lang || 'auto') + ':' + (keywords || ''),
          language: lang || 'en',
          ttft_ms: 1,
          decode_tps: 100,
          ...(wantWords ? { words: [{ word: 'w' + callIndex, start: 0.1, end: 0.5, probability: 0.99 }] } : {}),
        };
      } else if (ident === 'needle_stream_transcribe_process') {
        const [, len, lang, keywords, oPtr] = args;
        outPtr = oPtr;
        streamPass++;
        payload =
          streamPass === 1
            ? { text: 'hello', words: [], pending: 'wor', language: lang || 'en', received: len / 16000, pass_ms: 1 }
            : { text: 'world', words: [], pending: 'tail', language: lang || 'en', received: len / 16000, pass_ms: 1 };
      } else if (ident === 'needle_stream_transcribe_stop') {
        const [oPtr] = args;
        outPtr = oPtr;
        payload = { text: 'done', words: [], pending: '', language: 'en', received: 0, pass_ms: 1 };
      }
      lastJson = JSON.stringify(payload);
      const bytes = enc.encode(lastJson);
      heap.set(bytes, outPtr);
      heap[outPtr + bytes.length] = 0;
      return 0;
    },
  });
}
`
    fs.writeFileSync(gluePath, fakeGlue)
    fs.writeFileSync(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d]))
    fs.writeFileSync(weightsPath, Buffer.from('fake-weights'))

    const p = createWhistle({
      enginePath: gluePath,
      wasmPath,
      weightsPath,
    })

    // 32 seconds -> 2 windows (30s + 2s)
    const longWav = Buffer.from(
      encodeWav(makeSamples(32 * WHISTLE_SAMPLE_RATE), WHISTLE_SAMPLE_RATE),
    )
    const transcribeTwoWin = await p.transcribe({
      audio: longWav,
      language: 'en-US',
      prompt: 'molecule',
      timestampGranularity: 'word',
    })

    const badLang = await captureError(() => p.transcribe({ audio: sampleWav16k, language: 'ja' }))
    const badPath = await captureError(() =>
      createWhistle({ enginePath: gluePath }).transcribe({ audio: sampleWav16k }),
    )
    const badRate = await captureError(async () => {
      for await (const _ of p.transcribeStream(asAsync([makePcm16(1600)]), { sampleRate: 0 })) {
        // noop
      }
    })

    // 1.5s of 16kHz PCM -> 1 full 1s block + 0.5s tail block + streamStop
    const streamEvents = []
    for await (const ev of p.transcribeStream(asAsync([makePcm16(24000)]), {
      sampleRate: WHISTLE_SAMPLE_RATE,
      language: 'de-DE',
      prompt: 'kw1',
    })) {
      streamEvents.push(ev)
    }

    out.whistle = {
      name: p.name,
      streamingAppendOnly: p.streamingAppendOnly,
      maxClipSeconds: WHISTLE_MAX_CLIP_SECONDS,
      keywords: [
        normalizeKeywords(['alpha', 'beta']),
        normalizeKeywords('single'),
        normalizeKeywords(''),
        normalizeKeywords(null),
      ],
      transcribeTwoWin,
      badLang,
      badPath,
      badRate,
      streamEvents,
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

process.stdout.write(JSON.stringify(out))
