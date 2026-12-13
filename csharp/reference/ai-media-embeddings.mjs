import { text as readStdin } from 'node:stream/consumers'
import fs from 'node:fs'
import path from 'node:path'
import * as vllmOmni from '@molecule/api-ai-image-generation-vllm-omni'
import * as kandinsky from '@molecule/api-ai-video-generation-kandinsky'
import * as ltx from '@molecule/api-ai-video-generation-ltx'
import * as minimaxVideo from '@molecule/api-ai-video-generation-minimax'
import * as localEmb from '@molecule/api-ai-embeddings-local'
import * as gemma from '@molecule/api-ai-embeddings-embeddinggemma'

const { mode, baseUrl, tmpDir } = JSON.parse(await readStdin(process.stdin))

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      ...(err && typeof err === 'object' && 'status' in err ? { status: err.status } : {}),
      ...(err && typeof err === 'object' && 'statusCode' in err
        ? { statusCode: err.statusCode }
        : {}),
      ...(err && typeof err === 'object' && 'errorKey' in err ? { errorKey: err.errorKey } : {}),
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

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46])
const WEBP_BYTES = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
])

function buildWav({
  sampleRate,
  channels,
  bitsPerSample,
  audioFormat = 1,
  frames,
  extensiblePcm = false,
}) {
  const bytesPerSample = bitsPerSample / 8
  const dataBytes = frames * channels * bytesPerSample
  const fmtSize = extensiblePcm ? 40 : 16
  const out = new Uint8Array(12 + 8 + fmtSize + 8 + dataBytes)
  const view = new DataView(out.buffer)
  const writeAscii = (at, s) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 4 + 8 + fmtSize + 8 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, fmtSize, true)
  view.setUint16(20, extensiblePcm ? 0xfffe : audioFormat, true)
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channels * bytesPerSample, true)
  view.setUint16(32, channels * bytesPerSample, true)
  view.setUint16(34, bitsPerSample, true)
  if (extensiblePcm) {
    view.setUint16(36, 22, true)
    view.setUint16(38, bitsPerSample, true)
    view.setUint32(40, 0, true)
    view.setUint16(44, audioFormat, true)
  }
  const dataOffset = 12 + 8 + fmtSize
  writeAscii(dataOffset, 'data')
  view.setUint32(dataOffset + 4, dataBytes, true)
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const pos = dataOffset + 8 + (f * channels + c) * bytesPerSample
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

function roundNums(arr, digits = 5) {
  const factor = 10 ** digits
  return Array.from(arr, (v) => {
    const r = Math.round(v * factor) / factor
    return r === 0 ? 0 : r
  })
}

if (mode === 'vllm-omni') {
  delete process.env.VLLM_OMNI_BASE_URL
  delete process.env.VLLM_OMNI_API_KEY
  delete process.env.VLLM_OMNI_MODEL

  const pNoUrl = vllmOmni.createProvider()
  const pOk = vllmOmni.createProvider({ baseUrl: `${baseUrl}/vllm-omni/v1/`, apiKey: 'omni-key' })
  const pErr400 = vllmOmni.createProvider({ baseUrl: `${baseUrl}/vllm-err400` })
  const pErr422 = vllmOmni.createProvider({ baseUrl: `${baseUrl}/vllm-err422` })
  const pErr503 = vllmOmni.createProvider({ baseUrl: `${baseUrl}/vllm-err503` })

  console.log(
    JSON.stringify({
      constants: {
        name: pOk.name,
        defaultTimeoutMs: vllmOmni.DEFAULT_TIMEOUT_MS,
        qwenModel: vllmOmni.QWEN_IMAGE_2_1_MODEL,
        qwenSizes: vllmOmni.QWEN_IMAGE_2_1_SIZES,
        qwenMaxRefs: vllmOmni.QWEN_IMAGE_2_1_MAX_REFERENCE_IMAGES,
        h3Model: vllmOmni.MINIMAX_H3_IMAGE_MODEL,
        h3Sizes: vllmOmni.MINIMAX_H3_IMAGE_SIZES,
        h3MaxRefs: vllmOmni.MINIMAX_H3_IMAGE_MAX_REFERENCE_IMAGES,
        h3Steps: vllmOmni.MINIMAX_H3_IMAGE_STEPS,
        h3Guidance: vllmOmni.MINIMAX_H3_IMAGE_GUIDANCE,
        h3DefaultSize: vllmOmni.MINIMAX_H3_IMAGE_DEFAULT_SIZE,
      },
      secrets: vllmOmni.aiImageGenerationVllmOmniSecretDefinitions,
      helpers: {
        isQwen: ['Qwen/Qwen-Image-2.1', 'qwen-image-2.1', 'other'].map(vllmOmni.isQwenImage21),
        nearestQwen: ['1024x1024', '1920x1080', '1080x1920', 'auto', '0x100'].map(
          vllmOmni.nearestQwenImage21Size,
        ),
        transparent: vllmOmni.transparentPrompt('  A red sneaker, side view...  '),
        isH3: [
          'MiniMaxAI/MiniMax-H3-Image',
          'MiniMax-H3-Image-Highspeed',
          'Qwen/Qwen-Image-2.1',
        ].map(vllmOmni.isMinimaxH3Image),
        nearestH3: ['1024x1024', '1920x1080', '2520x1080', 'auto'].map(
          vllmOmni.nearestMinimaxH3ImageSize,
        ),
      },
      validations: {
        missingBaseUrl: await capture(() => pNoUrl.generate({ prompt: 'a' })),
        qwenTooManyRefs: await capture(() =>
          pOk.edit({
            image: PNG_BYTES,
            images: Array.from({ length: 10 }, () => PNG_BYTES),
            prompt: 'edit',
          }),
        ),
        h3TooManyRefs: await capture(() =>
          pOk.edit({
            model: 'MiniMaxAI/MiniMax-H3-Image',
            image: PNG_BYTES,
            images: Array.from({ length: 16 }, () => PNG_BYTES),
            prompt: 'edit',
          }),
        ),
        h3Mask: await capture(() =>
          pOk.edit({
            model: 'MiniMaxAI/MiniMax-H3-Image',
            image: PNG_BYTES,
            mask: PNG_BYTES,
            prompt: 'edit',
          }),
        ),
        h3BadSteps: await capture(() =>
          pOk.generateImage({
            model: 'MiniMaxAI/MiniMax-H3-Image',
            prompt: 'p',
            steps: 8,
          }),
        ),
        h3BadGuidance: await capture(() =>
          pOk.generateImage({
            model: 'MiniMaxAI/MiniMax-H3-Image',
            prompt: 'p',
            guidanceScale: 3,
          }),
        ),
        h3NegPrompt: await capture(() =>
          pOk.generateImage({
            model: 'MiniMaxAI/MiniMax-H3-Image',
            prompt: 'p',
            negativePrompt: 'blur',
          }),
        ),
        h3BadOutputFmt: await capture(() =>
          pOk.imageToImage({
            model: 'MiniMaxAI/MiniMax-H3-Image',
            image: PNG_BYTES,
            prompt: 'p',
            outputFormat: 'webp',
          }),
        ),
      },
      generateQwen: await capture(() => pOk.generate({ prompt: 'a fox', size: '1024x1024', n: 2 })),
      generateH3Default: await capture(() =>
        pOk.generate({ prompt: 'a castle', model: 'MiniMaxAI/MiniMax-H3-Image' }),
      ),
      generateCustom: await capture(() =>
        pOk.generate({ prompt: 'a tree', model: 'stabilityai/sdxl', size: '768x512' }),
      ),
      generateImageQwen: await capture(() =>
        pOk.generateImage({
          prompt: 'sky',
          negativePrompt: 'clouds',
          steps: 40,
          guidanceScale: 4,
          seed: 42,
          aspectRatio: '16:9',
          count: 1,
        }),
      ),
      generateImageH3Accepted: await capture(() =>
        pOk.generateImage({
          prompt: 'mountain',
          model: 'MiniMaxAI/MiniMax-H3-Image',
          steps: 6,
          guidanceScale: 1,
          width: 1920,
          height: 1080,
          seed: 9,
        }),
      ),
      editQwen: await capture(() =>
        pOk.edit({
          image: PNG_BYTES,
          images: [JPEG_BYTES, WEBP_BYTES],
          mask: PNG_BYTES,
          prompt: 'make blue',
          size: '1024x1024',
          n: 1,
        }),
      ),
      imageToImageQwen: await capture(() =>
        pOk.imageToImage({
          image: JPEG_BYTES,
          prompt: 'oil painting',
          steps: 20,
          guidanceScale: 3.5,
          negativePrompt: 'blur',
          outputFormat: 'webp',
          aspectRatio: '3:2',
          seed: 7,
          count: 1,
        }),
      ),
      imageToImageH3Png: await capture(() =>
        pOk.imageToImage({
          image: PNG_BYTES,
          model: 'MiniMaxAI/MiniMax-H3-Image',
          prompt: 'brighten',
          outputFormat: 'png',
          steps: 6,
          guidanceScale: 1,
        }),
      ),
      http400: await capture(() => pErr400.generate({ prompt: 'p' })),
      http422: await capture(() => pErr422.generate({ prompt: 'p' })),
      http503: await capture(() => pErr503.generate({ prompt: 'p' })),
    }),
  )
} else if (mode === 'kandinsky') {
  delete process.env.KANDINSKY_BASE_URL
  delete process.env.KANDINSKY_API_KEY
  delete process.env.KANDINSKY_MODEL

  const pNoUrl = kandinsky.createProvider()
  const pNoAuth = kandinsky.createProvider({ baseUrl: `${baseUrl}/kandinsky/v1/` })
  const pAuth = kandinsky.createProvider({ baseUrl: `${baseUrl}/kandinsky`, apiKey: 'k-secret-99' })

  const normalizeKStatus = (st) => {
    if (st && st.result && Buffer.isBuffer(st.result.data)) {
      return { ...st, result: { ...st.result, data: st.result.data.toString('base64') } }
    }
    return st
  }

  console.log(
    JSON.stringify({
      constants: {
        name: pNoAuth.name,
        defaultTimeoutMs: kandinsky.DEFAULT_TIMEOUT_MS,
        defaultModel: kandinsky.KANDINSKY_6_LITE_DISTILL_MODEL,
        defaultSize: kandinsky.KANDINSKY_6_DEFAULT_SIZE,
        fps: kandinsky.KANDINSKY_6_FPS,
        distillSteps: kandinsky.KANDINSKY_6_DISTILL_STEPS,
        distillGuidanceScale: kandinsky.KANDINSKY_6_DISTILL_GUIDANCE_SCALE,
        dimensionMultiple: kandinsky.KANDINSKY_6_DIMENSION_MULTIPLE,
      },
      secrets: kandinsky.aiVideoGenerationKandinskySecretDefinitions,
      helpers: {
        isDistilled: [
          'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers',
          'kandinskylab/Kandinsky-6.0-Base',
        ].map(kandinsky.isKandinskyDistilled),
        dimensions: [481, 100, 0, -5, 24, 864].map(kandinsky.kandinskyDimension),
        frames: [
          captureSync(() => kandinsky.framesForDuration(5, 24)),
          captureSync(() => kandinsky.framesForDuration(1, 24)),
          captureSync(() => kandinsky.framesForDuration(0, 24)),
          captureSync(() => kandinsky.framesForDuration(2, 0)),
          captureSync(() => kandinsky.framesForDuration(1e308, 24)),
        ],
      },
      validations: {
        missingBaseUrl: await capture(() => pNoUrl.generate({ prompt: 'a' })),
        nanDuration: await capture(() =>
          pNoAuth.generate({ prompt: 'a', durationSeconds: Number.NaN }),
        ),
        infFps: await capture(() =>
          pNoAuth.generate({ prompt: 'a', fps: Number.POSITIVE_INFINITY }),
        ),
        distillGuidance: await capture(() => pNoAuth.generate({ prompt: 'a', guidanceScale: 5 })),
        badIds: ['', '..', 'a/../b', '%2e%2e', 'a?x=1', 'a#f', 'a//b'].map((id) => ({ id })),
        badIdResults: await Promise.all(
          ['', '..', 'a/../b', '%2e%2e', 'a?x=1', 'a#f', 'a//b'].map((id) =>
            capture(() => pNoAuth.getStatus(id)),
          ),
        ),
      },
      generateDistilled: await capture(() => pNoAuth.generate({ prompt: 'waves on shore' })),
      generateBaseWithImage: await capture(() =>
        pNoAuth.generate({
          prompt: 'sunset',
          model: 'kandinskylab/Kandinsky-6.0-Base',
          width: 500,
          height: 300,
          durationSeconds: 5,
          fps: 24,
          negativePrompt: 'blur',
          seed: 12,
          generateAudio: false,
          image: JPEG_BYTES,
        }),
      ),
      statusQueued: await capture(() => pNoAuth.getStatus('job-queued')),
      statusInProgress: await capture(() => pNoAuth.getStatus('job-progress')),
      statusCompletedNoAuth: await capture(() => pNoAuth.getStatus('job-done')),
      statusCompletedAuth1: await capture(async () =>
        normalizeKStatus(await pAuth.getStatus('job-done')),
      ),
      statusCompletedAuth2: await capture(async () =>
        normalizeKStatus(await pAuth.getStatus('job-done')),
      ),
      statusFailedSafe: await capture(() => pAuth.getStatus('job-fail-safe')),
      statusFailedRedacted: await capture(() => pAuth.getStatus('job-fail-leak')),
      statusUnknown: await capture(() => pNoAuth.getStatus('job-unknown')),
      http500: await capture(() => pAuth.getStatus('job-500')),
      nonJson200: await capture(() => pNoAuth.getStatus('job-nonjson')),
      missingJobId: await capture(() =>
        kandinsky
          .createProvider({ baseUrl: `${baseUrl}/kandinsky-noid` })
          .generate({ prompt: 'x' }),
      ),
      unpollableMintedId: await capture(() =>
        kandinsky
          .createProvider({ baseUrl: `${baseUrl}/kandinsky-badid` })
          .generate({ prompt: 'x' }),
      ),
    }),
  )
} else if (mode === 'ltx') {
  delete process.env.LTXV_API_KEY
  delete process.env.LTX_MODEL
  delete process.env.LTX_BASE_URL

  const pNoKey = ltx.createProvider()
  const pOk = ltx.createProvider({ apiKey: 'ltx-key', baseUrl: `${baseUrl}/ltx/` })

  const badIds = [
    'bad',
    'ltx/other/ltx-2-5-fast/1',
    'ltx/text-to-video/unknown/1',
    'ltx/text-to-video/ltx-2-5-fast/',
    'ltx/text-to-video/ltx-2-5-fast/..',
    'ltx/text-to-video/ltx-2-5-fast/%2e%2e',
    'ltx/text-to-video/ltx-2-5-fast/a?x',
  ]

  console.log(
    JSON.stringify({
      constants: {
        name: pOk.name,
        defaultBaseUrl: ltx.DEFAULT_BASE_URL,
        defaultModel: ltx.DEFAULT_MODEL,
        defaultResolution: ltx.DEFAULT_RESOLUTION,
        models: ltx.LTX_MODELS,
        cameraMotions: ltx.LTX_CAMERA_MOTIONS,
        defaultTimeoutMs: ltx.DEFAULT_TIMEOUT_MS,
      },
      secrets: ltx.aiVideoGenerationLtxSecretDefinitions,
      validations: {
        missingKey: await capture(() => pNoKey.generate({ prompt: 'a' })),
        badModel: await capture(() => pOk.generate({ prompt: 'a', model: 'ltx-1' })),
        missingDuration23: await capture(() =>
          pOk.generate({ prompt: 'a', model: 'ltx-2-3-fast' }),
        ),
        nanDuration: await capture(() =>
          pOk.generate({ prompt: 'a', durationSeconds: Number.NaN }),
        ),
        infFps: await capture(() => pOk.generate({ prompt: 'a', fps: Number.POSITIVE_INFINITY })),
        badResolution: await capture(() => pOk.generate({ prompt: 'a', resolution: '1080p' })),
        badCamera: await capture(() => pOk.generate({ prompt: 'a', cameraMotion: 'pan_left' })),
        badIdResults: await Promise.all(badIds.map((id) => capture(() => pOk.getStatus(id)))),
      },
      generateT2VAuto: await capture(() => pOk.generate({ prompt: 'ocean' })),
      generateT2V23: await capture(() =>
        pOk.generate({
          prompt: 'city',
          model: 'ltx-2-3-pro',
          durationSeconds: 5.6,
          width: 1920,
          height: 1080,
          fps: 24.4,
          generateAudio: true,
          cameraMotion: 'dolly_in',
        }),
      ),
      generateI2VUrl: await capture(() =>
        pOk.generate({ prompt: 'animate', image: 'https://cdn.example/frame.png' }),
      ),
      generateI2VLtxUri: await capture(() =>
        pOk.generate({ prompt: 'animate', image: 'ltx://storage/abc' }),
      ),
      generateI2VUpload: await capture(() =>
        pOk.generate({ prompt: 'animate', image: JPEG_BYTES }),
      ),
      statusPending: await capture(() => pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-pending')),
      statusProcessing: await capture(() =>
        pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-processing'),
      ),
      statusCompleted: await capture(() => pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-done')),
      statusCompletedNoUrl: await capture(() =>
        pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-nourl'),
      ),
      statusFailed: await capture(() => pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-fail')),
      statusUnknown: await capture(() => pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-unknown')),
      http402: await capture(() => pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-402')),
      nonJson200: await capture(() => pOk.getStatus('ltx/text-to-video/ltx-2-5-fast/j-nonjson')),
      uploadMissingFields: await capture(() =>
        ltx
          .createProvider({ apiKey: 'ltx-key', baseUrl: `${baseUrl}/ltx-upload-missing` })
          .generate({ prompt: 'x', image: PNG_BYTES }),
      ),
      uploadPut403: await capture(() =>
        ltx
          .createProvider({ apiKey: 'ltx-key', baseUrl: `${baseUrl}/ltx-upload-403` })
          .generate({ prompt: 'x', image: PNG_BYTES }),
      ),
      unpollableMintedId: await capture(() =>
        ltx
          .createProvider({ apiKey: 'ltx-key', baseUrl: `${baseUrl}/ltx-badid` })
          .generate({ prompt: 'x' }),
      ),
    }),
  )
} else if (mode === 'minimax') {
  delete process.env.MINIMAX_API_KEY
  delete process.env.MINIMAX_BASE_URL
  delete process.env.MINIMAX_VIDEO_MODEL

  const pNoKey = minimaxVideo.createProvider()
  const pOk = minimaxVideo.createProvider({ apiKey: 'mm-key', baseUrl: `${baseUrl}/minimax/` })
  const pMax = minimaxVideo.createProvider({
    apiKey: 'mm-key',
    baseUrl: `${baseUrl}/minimax`,
    defaultModel: 'MiniMax-H3-Max',
    promptExpansionMode: 'quality',
  })

  const badIds = ['', '..', '%2e%2e', 'a?x', 'a#y']

  console.log(
    JSON.stringify({
      constants: {
        name: pOk.name,
        defaultBaseUrl: minimaxVideo.DEFAULT_BASE_URL,
        defaultModel: minimaxVideo.DEFAULT_MODEL,
        models: minimaxVideo.MINIMAX_VIDEO_MODELS,
        resolutions: minimaxVideo.MINIMAX_VIDEO_RESOLUTIONS,
        ratios: minimaxVideo.MINIMAX_VIDEO_RATIOS,
        defaultDurationSeconds: minimaxVideo.DEFAULT_DURATION_SECONDS,
        defaultResolution: minimaxVideo.DEFAULT_RESOLUTION,
        defaultRatio: minimaxVideo.DEFAULT_RATIO,
        defaultTimeoutMs: minimaxVideo.DEFAULT_TIMEOUT_MS,
      },
      secrets: minimaxVideo.aiVideoGenerationMinimaxSecretDefinitions,
      validations: {
        missingKey: await capture(() => pNoKey.generate({ prompt: 'a' })),
        badModel: await capture(() => pOk.generate({ prompt: 'a', model: 'MiniMax-H1' })),
        expansionOnNonMax: await capture(() =>
          minimaxVideo
            .createProvider({
              apiKey: 'mm-key',
              baseUrl: `${baseUrl}/minimax`,
              promptExpansionMode: 'quality',
            })
            .generate({ prompt: 'a', model: 'MiniMax-H3' }),
        ),
        durationTooLowH3: await capture(() => pOk.generate({ prompt: 'a', durationSeconds: 3 })),
        durationTooLowMax: await capture(() => pMax.generate({ prompt: 'a', durationSeconds: 4 })),
        durationTooHigh: await capture(() => pOk.generate({ prompt: 'a', durationSeconds: 16 })),
        durationNaN: await capture(() =>
          pOk.generate({ prompt: 'a', durationSeconds: Number.NaN }),
        ),
        badResolution: await capture(() => pOk.generate({ prompt: 'a', resolution: 'hd' })),
        twoKOnLite: await capture(() =>
          pOk.generate({ prompt: 'a', model: 'MiniMax-H3-Lite', resolution: '2560x1440' }),
        ),
        p480OnH3: await capture(() => pOk.generate({ prompt: 'a', resolution: '854x480' })),
        i2vOnLite: await capture(() =>
          pOk.generate({ prompt: 'a', model: 'MiniMax-H3-Lite', image: PNG_BYTES }),
        ),
        infDims: await capture(() =>
          pOk.generate({ prompt: 'a', width: Number.POSITIVE_INFINITY, height: 720 }),
        ),
        badIdResults: await Promise.all(badIds.map((id) => capture(() => pOk.getStatus(id)))),
      },
      generateDefault: await capture(() => pOk.generate({ prompt: 'a bird' })),
      generate2KPortrait: await capture(() =>
        pOk.generate({ prompt: 'waterfall', resolution: '1440x2560', durationSeconds: 10 }),
      ),
      generateMaxExpansion: await capture(() =>
        pMax.generate({ prompt: 'cinematic', width: 2520, height: 1080 }),
      ),
      generateI2VMmFile: await capture(() =>
        pOk.generate({
          prompt: 'dance',
          model: 'MiniMax-H3-Highspeed',
          image: 'mm_file://file-123',
          resolution: '854x480',
        }),
      ),
      generateI2VRawPng: await capture(() =>
        pOk.generate({
          prompt: 'smile',
          model: 'MiniMax-H3-Highspeed',
          image: PNG_BYTES,
        }),
      ),
      statusQueued: await capture(() => pOk.getStatus('t-queued')),
      statusRunning: await capture(() => pOk.getStatus('t-running')),
      statusSucceeded: await capture(() => pOk.getStatus('t-done')),
      statusSucceededNoUrl: await capture(() => pOk.getStatus('t-nourl')),
      statusFailed: await capture(() => pOk.getStatus('t-fail')),
      statusCancelled: await capture(() => pOk.getStatus('t-cancel')),
      statusNoTask: await capture(() => pOk.getStatus('t-notask')),
      statusUnknown: await capture(() => pOk.getStatus('t-unknown')),
      http401BaseResp: await capture(() => pOk.getStatus('t-401')),
      http500Plain: await capture(() => pOk.getStatus('t-500')),
      nonJson200: await capture(() => pOk.getStatus('t-nonjson')),
      missingTaskId: await capture(() =>
        minimaxVideo
          .createProvider({ apiKey: 'mm-key', baseUrl: `${baseUrl}/minimax-noid` })
          .generate({ prompt: 'x' }),
      ),
      unpollableTaskId: await capture(() =>
        minimaxVideo
          .createProvider({ apiKey: 'mm-key', baseUrl: `${baseUrl}/minimax-badid` })
          .generate({ prompt: 'x' }),
      ),
    }),
  )
} else if (mode === 'local') {
  for (const k of [
    'MOL_EMBEDDINGS_LOCAL_MODEL',
    'MOL_EMBEDDINGS_LOCAL_MODEL_PATH',
    'MOL_EMBEDDINGS_LOCAL_CACHE_DIR',
    'MOL_EMBEDDINGS_LOCAL_BATCH_SIZE',
    'MOL_EMBEDDINGS_LOCAL_THREADS',
    'MOL_EMBEDDINGS_LOCAL_TIMEOUT_MS',
  ]) {
    delete process.env[k]
  }

  const pDefault = localEmb.createProvider()
  const pCustom = localEmb.createProvider({ model: 'Xenova/all-MiniLM-L6-v2' })
  process.env.MOL_EMBEDDINGS_LOCAL_MODEL = 'mirror/bge'
  const pEnv = localEmb.createProvider()
  delete process.env.MOL_EMBEDDINGS_LOCAL_MODEL

  const emptyDefault = await pDefault.embed({ input: [] })
  const emptyDocs = await pDefault.embedDocuments([])
  const emptyCustom = await pCustom.embed({ input: [] })
  const emptyEnv = await pEnv.embed({ input: [] })

  await pDefault.close()
  const closedEmbed = await capture(() => pDefault.embed({ input: ['x'] }))
  const closedQuery = await capture(() => pDefault.embedQuery('x'))
  const closedDocs = await capture(() => pDefault.embedDocuments(['x']))

  await pCustom.close()
  await pEnv.close()

  console.log(
    JSON.stringify({
      name: pDefault.name,
      emptyDefault,
      emptyDocs,
      emptyCustom,
      emptyEnv,
      closedEmbed,
      closedQuery,
      closedDocs,
    }),
  )
} else if (mode === 'embeddinggemma') {
  for (const suffix of [
    'MODEL',
    'DTYPE',
    'DEVICE',
    'MODALITIES',
    'DIMENSIONS',
    'TASK',
    'CACHE_DIR',
    'MODEL_PATH',
    'BATCH_SIZE',
  ]) {
    delete process.env[`MOL_EMBEDDINGS_EMBEDDINGGEMMA_${suffix}`]
  }

  const rawVec = Array.from({ length: 768 }, (_, i) => (i === 0 ? 3 : 1))
  const norm = Math.hypot(...rawVec)
  const unitVec = rawVec.map((v) => v / norm)

  const tasks = [
    'search',
    'question-answering',
    'fact-checking',
    'code-retrieval',
    'classification',
    'clustering',
    'similarity',
  ]
  const prefixTable = {}
  for (const task of tasks) {
    prefixTable[task] = {
      query: gemma.applyTaskPrefix('hello', task, 'query'),
      document: gemma.applyTaskPrefix('hello', task, 'document'),
    }
  }

  const wav8 = buildWav({ sampleRate: 16000, channels: 1, bitsPerSample: 8, frames: 8 })
  const wav16Stereo = buildWav({ sampleRate: 48000, channels: 2, bitsPerSample: 16, frames: 24 })
  const wav24 = buildWav({ sampleRate: 16000, channels: 1, bitsPerSample: 24, frames: 8 })
  const wav32Int = buildWav({ sampleRate: 16000, channels: 1, bitsPerSample: 32, frames: 8 })
  const wav32Float = buildWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 32,
    audioFormat: 3,
    frames: 8,
  })
  const wav64Float = buildWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 64,
    audioFormat: 3,
    frames: 8,
  })
  const wavExtensible = buildWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 16,
    audioFormat: 1,
    frames: 8,
    extensiblePcm: true,
  })
  const badFormatWav = buildWav({
    sampleRate: 16000,
    channels: 1,
    bitsPerSample: 8,
    audioFormat: 7,
    frames: 8,
  })

  const localWavPath = path.join(tmpDir, 'gemma-clip.wav')
  fs.writeFileSync(localWavPath, wav16Stereo)

  const pDefault = gemma.createProvider()
  const pImage = gemma.createProvider({ modalities: ['image'] })
  process.env.MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES = 'image, audio'
  const pEnvMod = gemma.createProvider()
  delete process.env.MOL_EMBEDDINGS_EMBEDDINGGEMMA_MODALITIES

  console.log(
    JSON.stringify({
      constants: {
        name: pDefault.name,
        defaultModel: gemma.EMBEDDINGGEMMA_DEFAULT_MODEL,
        matryoshkaDimensions: gemma.MATRYOSHKA_DIMENSIONS,
        audioSampleRate: gemma.AUDIO_SAMPLE_RATE,
        defaultModalities: pDefault.modalities,
        imageModalities: pImage.modalities,
        envModalities: pEnvMod.modalities,
      },
      matryoshka: {
        same768: roundNums(gemma.truncateEmbedding(unitVec, 768).slice(0, 6)),
        trunc512: roundNums(gemma.truncateEmbedding(unitVec, 512).slice(0, 6)),
        trunc256: roundNums(gemma.truncateEmbedding(unitVec, 256).slice(0, 6)),
        trunc128: roundNums(gemma.truncateEmbedding(unitVec, 128).slice(0, 6)),
        zeroVec: gemma.truncateEmbedding([0, 0, 0, 0], 2),
      },
      prefixes: {
        isTask: [...tasks, 'searching', ''].map(gemma.isEmbeddingTask),
        table: prefixTable,
        alreadyTask: gemma.applyTaskPrefix('task: fact checking | query: x', 'search', 'query'),
        alreadyTitle: gemma.applyTaskPrefix('title: doc | text: x', 'search', 'document'),
      },
      media: {
        wav8: roundNums(gemma.decodeWav(wav8).samples),
        wav16StereoResampled: roundNums(gemma.resample(gemma.decodeWav(wav16Stereo), 16000)),
        wav24: roundNums(gemma.decodeWav(wav24).samples),
        wav32Int: roundNums(gemma.decodeWav(wav32Int).samples),
        wav32Float: roundNums(gemma.decodeWav(wav32Float).samples),
        wav64Float: roundNums(gemma.decodeWav(wav64Float).samples),
        wavExtensible: roundNums(gemma.decodeWav(wavExtensible).samples),
        nonWavErr: captureSync(() => gemma.decodeWav(new Uint8Array([1, 2, 3, 4]))),
        badFormatErr: captureSync(() => gemma.decodeWav(badFormatWav)),
        httpBytes: Buffer.from(await gemma.readMediaBytes(`${baseUrl}/media/clip.wav`)).toString(
          'base64',
        ),
        http404: await capture(() => gemma.readMediaBytes(`${baseUrl}/media/missing.wav`)),
        loadAudioFile: roundNums(await gemma.loadAudio(localWavPath)),
        loadAudioHttp: roundNums(
          await gemma.loadAudio({ data: `${baseUrl}/media/clip.wav`, mimeType: 'audio/x-wav' }),
        ),
        loadAudioBadMime: await capture(() =>
          gemma.loadAudio({ data: wav8, mimeType: 'audio/mpeg' }),
        ),
      },
      validations: {
        videoModality: captureSync(() => gemma.createProvider({ modalities: ['video'] })),
        badModality: captureSync(() => gemma.createProvider({ modalities: ['3d'] })),
        badDtype: captureSync(() => gemma.createProvider({ dtype: 'int8' })),
        badDevice: captureSync(() => gemma.createProvider({ device: 'cuda' })),
        badTask: captureSync(() => gemma.createProvider({ task: 'searching' })),
        badDimensions: captureSync(() => gemma.createProvider({ dimensions: 64 })),
        emptyEmbed: await pDefault.embed({ input: [] }),
        emptyDocs: await pDefault.embedDocuments([]),
        contentVideo: await capture(() =>
          pDefault.embedContent({ inputs: [{ video: new Uint8Array([1]) }] }),
        ),
        contentEmpty: await capture(() => pDefault.embedContent({ inputs: [{}] })),
        contentImageDisabled: await capture(() =>
          pDefault.embedContent({ inputs: [{ image: new Uint8Array([1]) }] }),
        ),
        contentAudioDisabled: await capture(() =>
          pDefault.embedContent({ inputs: [{ audio: new Uint8Array([1]) }] }),
        ),
      },
    }),
  )
} else {
  throw new Error(`Unknown mode: ${mode}`)
}
