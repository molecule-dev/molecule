import { text as readStdin } from 'node:stream/consumers'
import fs from 'node:fs'
import path from 'node:path'
import * as audio8 from '@molecule/api-ai-speech-audio8'
import * as confucius4 from '@molecule/api-ai-speech-confucius4'
import * as nemo from '@molecule/api-ai-speech-nemo-speech'
import * as whistle from '@molecule/api-ai-speech-whistle'

const input = JSON.parse(await readStdin(process.stdin))
const { mode, baseUrl, wsBaseUrl, tmpDir } = input

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      ...(err && typeof err === 'object' && 'status' in err ? { status: err.status } : {}),
      ...(err && typeof err === 'object' && 'code' in err && err.code !== undefined
        ? { code: err.code }
        : {}),
    }
  }
}

function captureSync(fn) {
  try {
    return { value: fn() }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      ...(err && typeof err === 'object' && 'status' in err ? { status: err.status } : {}),
      ...(err && typeof err === 'object' && 'code' in err && err.code !== undefined
        ? { code: err.code }
        : {}),
    }
  }
}

async function* chunkIterable(bytes, sizes) {
  let offset = 0
  let i = 0
  while (offset < bytes.length) {
    const size = sizes[i % sizes.length]
    const end = Math.min(offset + size, bytes.length)
    yield bytes.subarray(offset, end)
    offset = end
    i++
  }
}

async function drainStream(iterable) {
  const events = []
  for await (const evt of iterable) events.push(evt)
  return events
}

function buildPcmWav({ sampleRate, channels, bitsPerSample, audioFormat = 1, frames }) {
  const bytesPerSample = bitsPerSample / 8
  const dataBytes = frames * channels * bytesPerSample
  const out = new Uint8Array(44 + dataBytes)
  const view = new DataView(out.buffer)
  const writeAscii = (at, s) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, audioFormat, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, bitsPerSample, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const pos = 44 + (f * channels + c) * bytesPerSample
      const val = ((f * 13 + c * 7) % 100) / 100 - 0.5
      if (audioFormat === 3) {
        if (bitsPerSample === 32) view.setFloat32(pos, val, true)
        else view.setFloat64(pos, val, true)
      } else if (bitsPerSample === 8) {
        out[pos] = Math.max(0, Math.min(255, Math.round(val * 128 + 128)))
      } else if (bitsPerSample === 16) {
        view.setInt16(pos, Math.round(val * 32767), true)
      } else if (bitsPerSample === 24) {
        const i24 = Math.round(val * 8388607)
        out[pos] = i24 & 0xff
        out[pos + 1] = (i24 >> 8) & 0xff
        out[pos + 2] = (i24 >> 16) & 0xff
      } else if (bitsPerSample === 32) {
        view.setInt32(pos, Math.round(val * 2147483647), true)
      }
    }
  }
  return out
}

function makePcm16Bytes(sampleCount) {
  const out = new Uint8Array(sampleCount * 2)
  const view = new DataView(out.buffer)
  for (let i = 0; i < sampleCount; i++) {
    view.setInt16(i * 2, ((i * 257) % 20000) - 10000, true)
  }
  return out
}

function roundFloats(arr, digits = 5) {
  const factor = 10 ** digits
  return Array.from(arr, (v) => Math.round(v * factor) / factor)
}

if (mode === 'audio8') {
  delete process.env.AUDIO8_REALTIME_URL
  delete process.env.AUDIO8_TARGET_DELAY_MS

  const wav48Stereo = buildPcmWav({
    sampleRate: 48000,
    channels: 2,
    bitsPerSample: 16,
    frames: 480,
  })
  const wav8Bit = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 8, frames: 16 })
  const pcm48 = makePcm16Bytes(4800)

  const resampler = new audio8.Pcm16Resampler(48000, 16000)
  const rPart1 = resampler.push(pcm48.subarray(0, 3001))
  const rPart2 = resampler.push(pcm48.subarray(3001))
  const rFlush = resampler.flush()
  const rAll = Buffer.concat([rPart1, rPart2, rFlush]).toString('base64')

  const decoded48 = audio8.decodeWav(wav48Stereo)

  const pOk = audio8.createProvider({
    realtimeUrl: `${wsBaseUrl}/audio8/ok`,
    targetDelayMs: 320,
    chunkMs: 100,
    model: 'custom-audio8',
  })
  const streamOk = await capture(() =>
    drainStream(
      pOk.transcribeStream(chunkIterable(pcm48, [3001, 6599]), {
        sampleRate: 48000,
        language: 'zh-CN',
      }),
    ),
  )

  const pTranscribe = audio8.createProvider({
    realtimeUrl: `${wsBaseUrl}/audio8/transcribe`,
    defaultLanguage: 'en',
  })
  const transcribeOk = await capture(() => pTranscribe.transcribe({ audio: wav48Stereo }))

  const pErr = audio8.createProvider({ realtimeUrl: `${wsBaseUrl}/audio8/server-error` })
  const streamServerError = await capture(() =>
    drainStream(pErr.transcribeStream(chunkIterable(makePcm16Bytes(1600), [3200]))),
  )
  const transcribeServerError = await capture(() => pErr.transcribe({ audio: wav48Stereo }))

  const pClose = audio8.createProvider({ realtimeUrl: `${wsBaseUrl}/audio8/premature-close` })
  const streamPrematureClose = await capture(() =>
    drainStream(pClose.transcribeStream(chunkIterable(makePcm16Bytes(1600), [3200]))),
  )

  const pTimeout = audio8.createProvider({
    realtimeUrl: `${wsBaseUrl}/audio8/timeout`,
    finalTimeoutMs: 80,
  })
  const streamTimeout = await capture(() =>
    drainStream(pTimeout.transcribeStream(chunkIterable(makePcm16Bytes(1600), [3200]))),
  )

  process.env.AUDIO8_TARGET_DELAY_MS = '300'
  const envDelayInvalid = await capture(() =>
    drainStream(
      audio8
        .createProvider({ realtimeUrl: `${wsBaseUrl}/audio8/ok` })
        .transcribeStream(chunkIterable(makePcm16Bytes(1600), [3200])),
    ),
  )
  delete process.env.AUDIO8_TARGET_DELAY_MS

  console.log(
    JSON.stringify({
      constants: {
        name: pOk.name,
        streamingAppendOnly: pOk.streamingAppendOnly,
        defaultRealtimeUrl: audio8.DEFAULT_AUDIO8_REALTIME_URL,
        defaultTargetDelayMs: audio8.DEFAULT_TARGET_DELAY_MS,
        defaultModel: audio8.DEFAULT_AUDIO8_MODEL,
        defaultFinalTimeoutMs: audio8.DEFAULT_FINAL_TIMEOUT_MS,
      },
      secrets: audio8.aiSpeechAudio8SecretDefinitions,
      helpers: {
        lang: [
          captureSync(() => audio8.toAudio8Language(undefined, 'en')),
          captureSync(() => audio8.toAudio8Language('', 'zh')),
          captureSync(() => audio8.toAudio8Language('zh-CN', 'en')),
          captureSync(() => audio8.toAudio8Language('en_US', 'zh')),
          captureSync(() => audio8.toAudio8Language('fr', 'en')),
        ],
        delay: [240, 320, 360, 480, 560, 200, 600, 300, 480.5, Number.NaN].map((d) =>
          captureSync(() => audio8.assertTargetDelay(d)),
        ),
        isWavTrue: audio8.isWav(wav48Stereo),
        isWavFalse: audio8.isWav(new Uint8Array([1, 2, 3])),
        decoded48: {
          sampleRate: decoded48.sampleRate,
          channels: decoded48.channels,
          samplesBase64: Buffer.from(audio8.samplesToBytes(decoded48.samples)).toString('base64'),
        },
        decodeNonWav: captureSync(() => audio8.decodeWav(new Uint8Array([1, 2, 3]))),
        decode8Bit: captureSync(() => audio8.decodeWav(wav8Bit)),
        wavToTargetPcm: Buffer.from(audio8.wavToTargetPcm(wav48Stereo)).toString('base64'),
        resamplerAll: rAll,
        resamplerInvalid: captureSync(() => new audio8.Pcm16Resampler(0, 16000)),
      },
      streamOk,
      transcribeOk,
      streamServerError,
      transcribeServerError,
      streamPrematureClose,
      streamTimeout,
      envDelayInvalid,
    }),
  )
} else if (mode === 'confucius4') {
  delete process.env.CONFUCIUS4_WS_URL
  delete process.env.CONFUCIUS4_SECRET_KEY
  delete process.env.CONFUCIUS4_SYSTEM_PROMPT

  const wav16 = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 16, frames: 2560 })
  const pcm16 = makePcm16Bytes(2560)

  const missingKey = await capture(() =>
    drainStream(
      confucius4
        .createProvider({ wsUrl: `${wsBaseUrl}/confucius4/ok` })
        .transcribeStream(chunkIterable(pcm16, [5120])),
    ),
  )
  const promptTooLong = await capture(() =>
    drainStream(
      confucius4
        .createProvider({ wsUrl: `${wsBaseUrl}/confucius4/ok`, secretKey: 'sec-123' })
        .transcribeStream(chunkIterable(pcm16, [5120]), { prompt: 'a'.repeat(4001) }),
    ),
  )

  const pOk = confucius4.createProvider({
    wsUrl: `${wsBaseUrl}/confucius4/ok`,
    secretKey: 'sec-123',
    useVad: true,
    mode: 'fast',
    smooth: true,
  })
  const streamOk = await capture(() =>
    drainStream(
      pOk.transcribeStream(chunkIterable(pcm16, [5120]), { language: 'en', prompt: 'Molecule' }),
    ),
  )
  const transcribeOk = await capture(() =>
    pOk.transcribe({ audio: wav16, language: 'en', prompt: 'Molecule' }),
  )

  const pBadKey = confucius4.createProvider({
    wsUrl: `${wsBaseUrl}/confucius4/bad-key`,
    secretKey: 'wrong',
  })
  const streamBadKey = await capture(() =>
    drainStream(pBadKey.transcribeStream(chunkIterable(pcm16, [5120]))),
  )
  const transcribeBadKey = await capture(() => pBadKey.transcribe({ audio: wav16 }))

  const pErr = confucius4.createProvider({
    wsUrl: `${wsBaseUrl}/confucius4/server-error`,
    secretKey: 'sec-123',
  })
  const streamServerError = await capture(() =>
    drainStream(pErr.transcribeStream(chunkIterable(pcm16, [5120]))),
  )

  const pClose = confucius4.createProvider({
    wsUrl: `${wsBaseUrl}/confucius4/abnormal-close`,
    secretKey: 'sec-123',
  })
  const streamAbnormalClose = await capture(() =>
    drainStream(pClose.transcribeStream(chunkIterable(pcm16, [5120]))),
  )

  const pTimeout = confucius4.createProvider({
    wsUrl: `${wsBaseUrl}/confucius4/timeout`,
    secretKey: 'sec-123',
    finalTimeoutMs: 80,
  })
  const streamTimeout = await capture(() =>
    drainStream(pTimeout.transcribeStream(chunkIterable(pcm16, [5120]))),
  )

  console.log(
    JSON.stringify({
      constants: {
        name: pOk.name,
        streamingAppendOnly: pOk.streamingAppendOnly,
        defaultWsUrl: confucius4.DEFAULT_CONFUCIUS4_WS_URL,
        eos: confucius4.CONFUCIUS4_EOS,
        maxSystemPromptChars: confucius4.MAX_SYSTEM_PROMPT_CHARS,
        closeBadSecretKey: confucius4.CLOSE_BAD_SECRET_KEY,
        defaultFinalTimeoutMs: confucius4.DEFAULT_FINAL_TIMEOUT_MS,
      },
      secrets: confucius4.aiSpeechConfucius4SecretDefinitions,
      missingKey,
      promptTooLong,
      streamOk,
      transcribeOk,
      streamBadKey,
      transcribeBadKey,
      streamServerError,
      streamAbnormalClose,
      streamTimeout,
    }),
  )
} else if (mode === 'nemo') {
  delete process.env.NEMO_SPEECH_URL
  delete process.env.NEMO_SPEECH_API_KEY

  const wav48 = buildPcmWav({ sampleRate: 48000, channels: 2, bitsPerSample: 16, frames: 480 })
  const pcm16 = makePcm16Bytes(1600)

  const speakerInputs = [0, 2, '0', 'speaker_3', 'Speaker-4', 'speaker 5', 'alice', -1, '', null]
  const speakerLabels = speakerInputs.map((v) => nemo.speakerLabel(v) ?? null)
  const groupedSegments = nemo.segmentsFromWords([
    { word: 'Hello', start: 0, end: 0.4, speaker: 'speaker_0' },
    { word: 'there', start: 0.4, end: 0.8, speaker: 'speaker_0' },
    { word: 'hi', start: 0.9, end: 1.2, speaker: 'speaker_1' },
  ])
  const ungroupedSegments = nemo.segmentsFromWords([{ word: 'plain', start: 0, end: 0.5 }]) ?? null

  const pOk = nemo.createProvider({
    baseUrl: `${baseUrl}/nemo/v1/`,
    apiKey: 'nemo-key',
    defaultModel: 'parakeet-tdt',
    sessionUpdate: { diarization: true },
  })
  const pErr400 = nemo.createProvider({ baseUrl: `${baseUrl}/nemo-err400` })
  const pErr502 = nemo.createProvider({ baseUrl: `${baseUrl}/nemo-err502` })
  const pWsErr = nemo.createProvider({ baseUrl: `${baseUrl}/nemo-ws-error` })
  const pWsNoCreated = nemo.createProvider({
    baseUrl: `${baseUrl}/nemo-ws-nocreated`,
    finalTimeoutMs: 80,
  })
  const pWsClose = nemo.createProvider({ baseUrl: `${baseUrl}/nemo-ws-close` })

  console.log(
    JSON.stringify({
      constants: {
        name: pOk.name,
        streamingAppendOnly: pOk.streamingAppendOnly,
        defaultUrl: nemo.DEFAULT_NEMO_SPEECH_URL,
        defaultTimeoutMs: nemo.DEFAULT_TIMEOUT_MS,
        defaultFinalTimeoutMs: nemo.DEFAULT_FINAL_TIMEOUT_MS,
        maxDiarizationSpeakers: nemo.MAX_DIARIZATION_SPEAKERS,
      },
      secrets: nemo.aiSpeechNemoSpeechSecretDefinitions,
      helpers: { speakerLabels, groupedSegments, ungroupedSegments },
      validations: {
        diarizeText: await capture(() =>
          pOk.transcribe({ audio: wav48, diarize: true, responseFormat: 'text' }),
        ),
        maxZero: await capture(() => pOk.transcribe({ audio: wav48, maxSpeakers: 0 })),
        maxNine: await capture(() => pOk.diarize({ audio: wav48, maxSpeakers: 9 })),
        maxFloat: await capture(() => pOk.diarize({ audio: wav48, maxSpeakers: 1.5 })),
      },
      transcribeVerboseDiarize: await capture(() =>
        pOk.transcribe({ audio: wav48, language: 'en', diarize: true, maxSpeakers: 4 }),
      ),
      transcribeText: await capture(() => pOk.transcribe({ audio: wav48, responseFormat: 'text' })),
      transcribeHttp400: await capture(() => pErr400.transcribe({ audio: wav48 })),
      transcribeHttp502: await capture(() => pErr502.transcribe({ audio: wav48 })),
      diarizeOk: await capture(() => pOk.diarize({ audio: wav48, maxSpeakers: 4 })),
      streamOk: await capture(() =>
        drainStream(pOk.transcribeStream(chunkIterable(pcm16, [3200]))),
      ),
      streamServerError: await capture(() =>
        drainStream(pWsErr.transcribeStream(chunkIterable(pcm16, [3200]))),
      ),
      streamReadyTimeout: await capture(() =>
        drainStream(pWsNoCreated.transcribeStream(chunkIterable(pcm16, [3200]))),
      ),
      streamAbnormalClose: await capture(() =>
        drainStream(pWsClose.transcribeStream(chunkIterable(pcm16, [3200]))),
      ),
    }),
  )
} else if (mode === 'whistle') {
  for (const k of [
    'WHISTLE_ENGINE_URL',
    'WHISTLE_WEIGHTS_URL',
    'NEEDLE_WHISTLE_WEIGHTS',
    'NEEDLE_ENGINE_PATH',
    'NEEDLE_WASM_PATH',
  ]) {
    delete process.env[k]
  }

  const wav8 = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 8, frames: 8 })
  const wav16Stereo = buildPcmWav({ sampleRate: 48000, channels: 2, bitsPerSample: 16, frames: 24 })
  const wav24 = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 24, frames: 8 })
  const wav32Int = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 32, frames: 8 })
  const wav32Float = buildPcmWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 32,
    audioFormat: 3,
    frames: 8,
  })
  const wav1s = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 16, frames: 16000 })
  const wav2s = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 16, frames: 32000 })
  const wav61s = buildPcmWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 16,
    frames: 61 * 16000,
  })

  const riffAvi = new Uint8Array(12)
  riffAvi.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20])
  const shortFmt = new Uint8Array(24)
  shortFmt.set([
    0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20, 16, 0, 0,
    0,
  ])
  const noFmt = new Uint8Array(24)
  noFmt.set([
    0x52, 0x49, 0x46, 0x46, 16, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x64, 0x61, 0x74, 0x61, 4, 0, 0, 0,
    1, 2, 3, 4,
  ])
  const noData = wav8.slice(0, 36)
  const mulawWav = buildPcmWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 8,
    audioFormat: 0x0007,
    frames: 8,
  })
  const extWav = buildPcmWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 16,
    audioFormat: 0xfffe,
    frames: 8,
  })
  const pcm12Wav = buildPcmWav({ sampleRate: 16000, channels: 1, bitsPerSample: 16, frames: 8 })
  new DataView(pcm12Wav.buffer).setUint16(34, 12, true)
  const float64Wav = buildPcmWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 64,
    audioFormat: 3,
    frames: 8,
  })
  const rateLowWav = buildPcmWav({ sampleRate: 1000, channels: 1, bitsPerSample: 16, frames: 8 })
  const rateHighWav = buildPcmWav({ sampleRate: 500000, channels: 1, bitsPerSample: 16, frames: 8 })

  const rId = new whistle.FloatBlockResampler(16000, 16000, 4)
  const idBlocks = [
    ...rId.push(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5])).map((b) => roundFloats(b)),
    roundFloats(rId.flush()),
  ]

  const rFrac = new whistle.FloatBlockResampler(44100, 16000, 4)
  const fracInput = Float32Array.from({ length: 24 }, (_, i) => i / 24)
  const fracBlocks1 = rFrac.push(fracInput.subarray(0, 14)).map((b) => roundFloats(b))
  const fracFlush1 = roundFloats(rFrac.flush())
  const fracBlocks2 = rFrac.push(fracInput.subarray(14)).map((b) => roundFloats(b))
  const fracFlush2 = rFrac.flush()

  const weightsLocalPath = path.join(tmpDir, 'local-whistle.cact')
  fs.writeFileSync(
    weightsLocalPath,
    Uint8Array.from({ length: 64 }, (_, i) => (i * 3 + 5) & 0xff),
  )

  const pNormal = whistle.createProvider({
    engineUrl: `${baseUrl}/whistle/normal/needle.js`,
    weightsUrl: `${baseUrl}/whistle/normal/whistle.cact`,
  })
  const transcribeOk = await capture(() =>
    pNormal.transcribe({
      audio: wav2s,
      timestampGranularity: 'word',
      language: 'de-DE',
      prompt: 'Acme\nvialoh',
    }),
  )

  const pSilence = whistle.createProvider({
    engineUrl: `${baseUrl}/whistle/silence/needle.js`,
    weightsUrl: `${baseUrl}/whistle/silence/whistle.cact`,
  })
  const transcribeSilence = await capture(() => pSilence.transcribe({ audio: wav1s }))

  const pWindowed = whistle.createProvider({
    engineUrl: `${baseUrl}/whistle/windowed/needle.js`,
    weightsUrl: `${baseUrl}/whistle/windowed/whistle.cact`,
  })
  const transcribeWindowed = await capture(() =>
    pWindowed.transcribe({ audio: wav61s, timestampGranularity: 'word' }),
  )

  const unsupportedLanguage = await capture(() =>
    pNormal.transcribe({ audio: wav1s, language: 'pt' }),
  )
  const engineWithoutWasm = await capture(() =>
    whistle.createProvider({ enginePath: '/opt/needle.js' }).transcribe({ audio: wav1s }),
  )

  const pcm2s = new Uint8Array(2 * 16000 * 2)
  for (let i = 0; i < pcm2s.length; i++) pcm2s[i] = (i * 7) & 0xff
  const streamOk = await capture(() =>
    drainStream(pNormal.transcribeStream(chunkIterable(pcm2s, [3333]))),
  )

  const streamBadRates = []
  for (const rate of [0, -8000, Number.NaN]) {
    streamBadRates.push(
      await capture(() =>
        drainStream(
          pNormal.transcribeStream(chunkIterable(pcm2s.subarray(0, 3200), [1600]), {
            sampleRate: rate,
          }),
        ),
      ),
    )
  }

  const pLocalWeights = whistle.createProvider({
    engineUrl: `${baseUrl}/whistle/normal/needle.js`,
    weightsPath: weightsLocalPath,
  })
  const localWeightsOk = await capture(() => pLocalWeights.transcribe({ audio: wav1s }))

  const pFail404 = whistle.createProvider({
    engineUrl: `${baseUrl}/whistle/normal/needle.js`,
    weightsUrl: `${baseUrl}/whistle/fail404/whistle.cact`,
  })
  const download404 = await capture(() => pFail404.transcribe({ audio: wav1s }))

  console.log(
    JSON.stringify({
      constants: {
        name: pNormal.name,
        streamingAppendOnly: pNormal.streamingAppendOnly,
        languages: whistle.WHISTLE_LANGUAGES,
        defaultEngineUrl: whistle.DEFAULT_WHISTLE_ENGINE_URL,
        defaultWeightsUrl: whistle.DEFAULT_WHISTLE_WEIGHTS_URL,
        sampleRate: whistle.WHISTLE_SAMPLE_RATE,
        maxClipSeconds: whistle.WHISTLE_MAX_CLIP_SECONDS,
      },
      secrets: whistle.aiSpeechWhistleSecretDefinitions,
      helpers: {
        keywords: [
          whistle.normalizeKeywords(['Acme', 'vialoh']),
          whistle.normalizeKeywords('single'),
          whistle.normalizeKeywords(''),
          whistle.normalizeKeywords([]),
          whistle.normalizeKeywords(null),
          whistle.normalizeKeywords(undefined),
        ],
        wavOk: {
          pcm8: roundFloats(whistle.decodeWavToMono16k(wav8).samples),
          pcm16Stereo: roundFloats(whistle.decodeWavToMono16k(wav16Stereo).samples),
          pcm24: roundFloats(whistle.decodeWavToMono16k(wav24).samples),
          pcm32Int: roundFloats(whistle.decodeWavToMono16k(wav32Int).samples),
          float32: roundFloats(whistle.decodeWavToMono16k(wav32Float).samples),
        },
        wavErrors: [
          new Uint8Array([1, 2, 3, 4]),
          riffAvi,
          shortFmt,
          noFmt,
          noData,
          mulawWav,
          extWav,
          pcm12Wav,
          float64Wav,
          rateLowWav,
          rateHighWav,
        ].map((buf) => captureSync(() => whistle.decodeWavToMono16k(buf))),
        resampler: {
          idBlocks,
          fracBlocks1,
          fracFlush1,
          fracBlocks2,
          fracFlush2: fracFlush2 ? roundFloats(fracFlush2) : null,
          badFrom: captureSync(() => new whistle.FloatBlockResampler(0, 16000, 4)),
          badTo: captureSync(() => new whistle.FloatBlockResampler(16000, -1, 4)),
          badBlock: captureSync(() => new whistle.FloatBlockResampler(16000, 16000, Number.NaN)),
        },
      },
      transcribeOk,
      transcribeSilence,
      transcribeWindowed,
      unsupportedLanguage,
      engineWithoutWasm,
      streamOk,
      streamBadRates,
      localWeightsOk,
      download404,
    }),
  )
} else {
  throw new Error(`Unknown mode: ${mode}`)
}
