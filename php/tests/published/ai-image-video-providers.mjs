import { createProvider as createOpenAIImg } from '@molecule/api-ai-image-generation-openai'
import { createProvider as createMiniMaxImg } from '@molecule/api-ai-image-generation-minimax'
import { createProvider as createStabilityImg } from '@molecule/api-ai-image-generation-stability'
import {
  createProvider as createVllmImg,
  isQwenImage21,
  isMinimaxH3Image,
  nearestQwenImage21Size,
  nearestMinimaxH3ImageSize,
  transparentPrompt,
} from '@molecule/api-ai-image-generation-vllm-omni'
import {
  createProvider as createKandinsky,
  isKandinskyDistilled,
  kandinskyDimension,
  framesForDuration,
} from '@molecule/api-ai-video-generation-kandinsky'
import { createProvider as createLtx } from '@molecule/api-ai-video-generation-ltx'
import { createProvider as createMiniMaxVid } from '@molecule/api-ai-video-generation-minimax'

const realSetTimeout = globalThis.setTimeout

const normalizeResult = (val) => {
  if (val === null || val === undefined) return val
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return { __b64__: Buffer.from(val).toString('base64') }
  }
  if (Array.isArray(val)) return val.map(normalizeResult)
  if (typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) out[k] = normalizeResult(v)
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
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    return { kind: 'binary', value: Buffer.from(body).toString('base64') }
  }
  if (body instanceof Blob) {
    return { kind: 'binary', value: Buffer.from(await body.arrayBuffer()).toString('base64') }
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
      redirect: init.redirect ?? null,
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
    return { ok: true, value: normalizeResult(value), requests, delays }
  } catch (e) {
    return { ok: false, message: e.message, status: e.status ?? null, requests, delays }
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString('base64')

const out = {}

// 1. ai-image-generation-openai
{
  const p = createOpenAIImg({
    apiKey: 'oa-img-key',
    baseUrl: 'https://oa-img.invalid',
    defaultQuality: 'high',
  })
  const cases = { name: p.name }
  cases.genGpt = await runHttp(
    [{ status: 200, json: { data: [{ b64_json: pngB64, revised_prompt: 'clean cat' }] } }],
    () => p.generate({ prompt: 'a cat', size: '800x600', n: 2 }),
  )
  cases.genDalle3 = await runHttp(
    [{ status: 200, json: { data: [{ url: 'https://cdn.invalid/1.png', b64_json: pngB64 }] } }],
    () =>
      p.generate({
        model: 'dall-e-3',
        prompt: 'tall tower',
        size: '600x900',
        responseFormat: 'base64',
        quality: 'hd',
      }),
  )
  cases.edit = await runHttp([{ status: 200, json: { data: [{ b64_json: pngB64 }] } }], () =>
    p.edit({ image: pngB64, mask: pngB64, prompt: 'add hat', n: 1, size: '1024x1024' }),
  )
  cases.retry429 = await runHttp(
    [
      { status: 429, headers: { 'retry-after': '1' }, json: { error: { message: 'rate limit' } } },
      { status: 200, json: { data: [{ b64_json: pngB64 }] } },
    ],
    () => p.generate({ prompt: 'retry' }),
  )
  cases.err400 = await runHttp(
    [{ status: 400, json: { error: { message: 'safety rejected' } } }],
    () => p.generate({ prompt: 'bad' }),
  )
  out.openaiImg = cases
}

// 2. ai-image-generation-minimax
{
  const noKey = createMiniMaxImg({ apiKey: '', baseUrl: 'https://mm-img.invalid' })
  const p = createMiniMaxImg({
    apiKey: 'mm-img-key',
    baseUrl: 'https://mm-img.invalid/v1/',
    disablePromptEnhanced: true,
  })
  const cases = { name: p.name }
  cases.noKey = await runHttp([], () => noKey.generate({ prompt: 'hi' }))
  cases.badModel = await runHttp([], () => p.generate({ model: 'unknown', prompt: 'hi' }))
  cases.badN = await runHttp([], () => p.generate({ prompt: 'hi', n: 11 }))
  cases.badSize = await runHttp([], () => p.generate({ prompt: 'hi', size: 'wide' }))
  cases.maskRejected = await runHttp([], () =>
    p.edit({ image: pngB64, mask: pngB64, prompt: 'edit' }),
  )
  cases.tooManyRefs = await runHttp([], () =>
    p.edit({ image: pngB64, images: Array.from({ length: 16 }, () => pngB64), prompt: 'edit' }),
  )
  cases.generate = await runHttp(
    [
      {
        status: 200,
        json: {
          data: [
            { error: { code: '1001', message: 'filtered' } },
            { b64_json: pngB64, url: 'https://mm.invalid/a.png', revised_prompt: 'enhanced' },
          ],
        },
      },
    ],
    () => p.generate({ prompt: 'sunset', n: 2, size: '1024x1024', responseFormat: 'base64' }),
  )
  cases.edit = await runHttp(
    [{ status: 200, json: { data: [{ url: 'https://mm.invalid/edited.png' }] } }],
    () =>
      p.edit({
        image: jpegB64,
        images: ['https://cdn.invalid/ref.png', 'mm_file:abc'],
        prompt: 'combine styles',
        size: 'auto',
      }),
  )
  cases.allFailed = await runHttp(
    [{ status: 200, json: { data: [{ error: { code: 'E1', message: 'blocked' } }] } }],
    () => p.generate({ prompt: 'blocked' }),
  )
  cases.err500 = await runHttp([{ status: 500, json: { error: { message: 'boom' } } }], () =>
    p.generate({ prompt: 'err' }),
  )
  out.minimaxImg = cases
}

// 3. ai-image-generation-stability
{
  const cases = {}
  try {
    createStabilityImg({ apiKey: '' })
    cases.missingKey = { ok: true }
  } catch (e) {
    cases.missingKey = { ok: false, message: e.message }
  }
  const p = createStabilityImg({ apiKey: 'stab-key', baseUrl: 'https://stab.invalid' })
  cases.name = p.name
  cases.genSd3 = await runHttp(
    [
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
        json: { image: pngB64, seed: 100 },
      },
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
        json: { image: pngB64, seed: 101 },
      },
    ],
    () =>
      p.generate({
        prompt: 'forest',
        negativePrompt: 'fog',
        count: 2,
        width: 1024,
        height: 768,
        seed: 100,
        guidanceScale: 7,
        steps: 30,
        outputFormat: 'png',
      }),
  )
  cases.genUltraBinary = await runHttp(
    [{ status: 200, headers: { 'content-type': 'image/webp', 'x-seed': '55' }, b64: pngB64 }],
    () =>
      p.generate({
        model: 'ultra',
        prompt: 'mountain',
        width: 1920,
        height: 1080,
        stylePreset: 'cinematic',
        outputFormat: 'webp',
      }),
  )
  cases.img2img = await runHttp(
    [
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
        json: { image: pngB64, seed: 7 },
      },
    ],
    () =>
      p.imageToImage({
        image: pngB64,
        prompt: 'oil painting',
        strength: 0.65,
        negativePrompt: 'blur',
        seed: 7,
      }),
  )
  cases.upscale = await runHttp(
    [{ status: 200, headers: { 'content-type': 'application/json' }, json: { image: pngB64 } }],
    () =>
      p.upscale({
        image: pngB64,
        prompt: 'sharp details',
        width: 2048,
        height: 2048,
        outputFormat: 'jpeg',
      }),
  )
  cases.retry429 = await runHttp(
    [
      { status: 429, headers: { 'retry-after': '1' }, json: { message: 'slow down' } },
      { status: 200, headers: { 'content-type': 'application/json' }, json: { image: pngB64 } },
    ],
    () => p.generate({ prompt: 'retry' }),
  )
  cases.err400 = await runHttp(
    [
      {
        status: 400,
        headers: { 'content-type': 'application/json' },
        json: { message: 'invalid aspect ratio' },
      },
    ],
    () => p.generate({ prompt: 'bad' }),
  )
  out.stabilityImg = cases
}

// 4. ai-image-generation-vllm-omni
{
  const noBase = createVllmImg({})
  const p = createVllmImg({ baseUrl: 'https://vllm.invalid/v1/', apiKey: 'vl-key' })
  const cases = {
    name: p.name,
    helpers: {
      isQwen1: isQwenImage21('Qwen/Qwen-Image-2.1'),
      isQwen2: isQwenImage21('other'),
      isH31: isMinimaxH3Image('MiniMaxAI/MiniMax-H3-Image'),
      isH32: isMinimaxH3Image('other'),
      snapQwen: nearestQwenImage21Size('1920x1080'),
      snapH3: nearestMinimaxH3ImageSize('1920x1080'),
      transparent: transparentPrompt('A red apple.'),
    },
  }
  cases.noBase = await runHttp([], () => noBase.generate({ prompt: 'hi' }))
  cases.genQwen = await runHttp([{ status: 200, json: { data: [{ b64_json: pngB64 }] } }], () =>
    p.generate({ prompt: 'city', size: '1920x1080', n: 1 }),
  )
  cases.genH3DefaultSize = await runHttp(
    [{ status: 200, json: { data: [{ b64_json: pngB64 }] } }],
    () => p.generate({ model: 'MiniMaxAI/MiniMax-H3-Image', prompt: 'hero' }),
  )
  cases.genImageQwen = await runHttp(
    [{ status: 200, json: { data: [{ b64_json: pngB64 }] } }],
    () =>
      p.generateImage({
        prompt: 'portrait',
        aspectRatio: '3:4',
        negativePrompt: 'blur',
        steps: 20,
        guidanceScale: 4.5,
        seed: 99,
        count: 1,
      }),
  )
  cases.h3BadSteps = await runHttp([], () =>
    p.generateImage({ model: 'MiniMaxAI/MiniMax-H3-Image', prompt: 'x', steps: 20 }),
  )
  cases.h3BadGuidance = await runHttp([], () =>
    p.generateImage({ model: 'MiniMaxAI/MiniMax-H3-Image', prompt: 'x', guidanceScale: 7 }),
  )
  cases.h3NegPrompt = await runHttp([], () =>
    p.generateImage({ model: 'MiniMaxAI/MiniMax-H3-Image', prompt: 'x', negativePrompt: 'no' }),
  )
  cases.editQwen = await runHttp([{ status: 200, json: { data: [{ b64_json: pngB64 }] } }], () =>
    p.edit({
      image: jpegB64,
      images: [pngB64],
      mask: pngB64,
      prompt: 'inpaint',
      size: '1024x1024',
      n: 1,
    }),
  )
  cases.editH3MaskErr = await runHttp([], () =>
    p.edit({ model: 'MiniMaxAI/MiniMax-H3-Image', image: pngB64, mask: pngB64, prompt: 'no mask' }),
  )
  cases.editQwenTooMany = await runHttp([], () =>
    p.edit({ image: pngB64, images: Array.from({ length: 10 }, () => pngB64), prompt: 'many' }),
  )
  cases.img2imgQwen = await runHttp([{ status: 200, json: { data: [{ b64_json: pngB64 }] } }], () =>
    p.imageToImage({
      image: pngB64,
      prompt: 'sketch',
      width: 1600,
      height: 900,
      outputFormat: 'webp',
      negativePrompt: 'noise',
      steps: 15,
      guidanceScale: 3,
      seed: 12,
      count: 1,
    }),
  )
  cases.img2imgH3FormatErr = await runHttp([], () =>
    p.imageToImage({
      model: 'MiniMaxAI/MiniMax-H3-Image',
      image: pngB64,
      prompt: 'x',
      outputFormat: 'jpeg',
    }),
  )
  out.vllmImg = cases
}

// 5. ai-video-generation-kandinsky
{
  const noBase = createKandinsky({})
  const pKey = createKandinsky({ baseUrl: 'https://kand.invalid/v1/', apiKey: 'k-secret-key' })
  const pNoKey = createKandinsky({ baseUrl: 'https://kand.invalid/' })
  const cases = {
    name: pKey.name,
    helpers: {
      dist1: isKandinskyDistilled('kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers'),
      dist2: isKandinskyDistilled('kandinskylab/Kandinsky-6.0-Base'),
      dim1: kandinskyDimension(850),
      dim2: kandinskyDimension(4),
      frames1: framesForDuration(5, 24),
      frames2: framesForDuration(2.5, 16),
    },
  }
  cases.noBase = await runHttp([], () => noBase.generate({ prompt: 'wave' }))
  cases.badGuidanceDistill = await runHttp([], () =>
    pKey.generate({ prompt: 'wave', guidanceScale: 5 }),
  )
  cases.nonFinite = await runHttp([], () =>
    pKey.generate({ prompt: 'wave', durationSeconds: Infinity }),
  )
  cases.generateDistill = await runHttp(
    [{ status: 200, json: { id: 'job-123', created_at: 1700000000 } }],
    () =>
      pKey.generate({
        prompt: 'ocean waves',
        negativePrompt: 'blur',
        width: 850,
        height: 470,
        fps: 24,
        durationSeconds: 5,
        seed: 42,
        generateAudio: true,
        image: jpegB64,
      }),
  )
  cases.generateNonDistill = await runHttp(
    [{ status: 200, json: { id: 'job-456', created_at: '2026-01-01T00:00:00Z' } }],
    () =>
      pKey.generate({
        model: 'kandinskylab/Kandinsky-6.0-Base',
        prompt: 'sunset',
        resolution: '1280x720',
        steps: 40,
        guidanceScale: 5,
      }),
  )
  cases.statusPending = await runHttp(
    [
      {
        status: 200,
        json: {
          id: 'job-123',
          status: 'queued',
          model: 'kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers',
          created_at: 1700000000,
        },
      },
    ],
    () => pKey.getStatus('job-123'),
  )
  cases.statusCompletedWithKeyCached = await runHttp(
    [
      {
        status: 200,
        json: {
          id: 'job-123',
          status: 'completed',
          created_at: 1700000000,
          completed_at: 1700000010,
          expires_at: 1700003600,
          duration_s: 5,
          media_type: 'video/mp4',
        },
      },
      {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
        b64: Buffer.from('MP4BYTES').toString('base64'),
      },
      {
        status: 200,
        json: {
          id: 'job-123',
          status: 'completed',
          created_at: 1700000000,
          completed_at: 1700000010,
        },
      },
    ],
    async () => [await pKey.getStatus('job-123'), await pKey.getStatus('job-123')],
  )
  cases.statusCompletedNoKey = await runHttp(
    [{ status: 200, json: { id: 'job-789', status: 'completed', duration_s: 4 } }],
    () => pNoKey.getStatus('job-789'),
  )
  cases.statusFailed = await runHttp(
    [{ status: 200, json: { id: 'job-bad', status: 'failed', error: { code: 'OOM_ERROR' } } }],
    () => pKey.getStatus('job-bad'),
  )
  cases.statusFailedKeyLeak = await runHttp(
    [
      {
        status: 200,
        json: { id: 'job-leak', status: 'failed', error: { code: 'err-k-secret-key' } },
      },
    ],
    () => pKey.getStatus('job-leak'),
  )
  cases.badJobId = await runHttp([], () => pKey.getStatus('../etc/passwd'))
  out.kandinsky = cases
}

// 6. ai-video-generation-ltx
{
  const noKey = createLtx({ apiKey: '' })
  const p = createLtx({ apiKey: 'ltx-key', baseUrl: 'https://ltx.invalid/' })
  const cases = { name: p.name }
  cases.noKey = await runHttp([], () => noKey.generate({ prompt: 'hi' }))
  cases.badModel = await runHttp([], () => p.generate({ model: 'ltx-1', prompt: 'hi' }))
  cases.missingDurationOldModel = await runHttp([], () =>
    p.generate({ model: 'ltx-2-3-fast', prompt: 'hi' }),
  )
  cases.badCameraMotion = await runHttp([], () =>
    p.generate({ prompt: 'hi', cameraMotion: 'barrel_roll' }),
  )
  cases.badResolution = await runHttp([], () => p.generate({ prompt: 'hi', resolution: '4K' }))
  cases.textToVideo = await runHttp(
    [{ status: 200, json: { id: 'vid_001', created_at: '2026-12-01T00:00:00Z' } }],
    () =>
      p.generate({
        prompt: 'drone shot',
        width: 1920,
        height: 1080,
        fps: 24,
        generateAudio: true,
        cameraMotion: 'dolly_in',
      }),
  )
  cases.imageToVideoUpload = await runHttp(
    [
      {
        status: 200,
        json: {
          upload_url: 'https://upload.invalid/signed',
          storage_uri: 'ltx:file/abc',
          required_headers: { 'x-amz-acl': 'private' },
        },
      },
      { status: 200, raw: '' },
      { status: 200, json: { id: 'vid_002' } },
    ],
    () =>
      p.generate({ model: 'ltx-2-3-pro', prompt: 'animate', durationSeconds: 6, image: jpegB64 }),
  )
  cases.statusCompleted = await runHttp(
    [
      {
        status: 200,
        json: {
          status: 'completed',
          created_at: '2026-12-01T00:00:00Z',
          completed_at: '2026-12-01T00:01:00Z',
          result: { video_url: 'https://cdn.invalid/v.mp4' },
        },
      },
    ],
    () => p.getStatus('ltx/text-to-video/ltx-2-5-fast/vid_001'),
  )
  cases.statusFailed = await runHttp(
    [{ status: 200, json: { status: 'failed', error: { message: 'policy', type: 'safety' } } }],
    () => p.getStatus('ltx/text-to-video/ltx-2-5-fast/vid_001'),
  )
  cases.badJobId = await runHttp([], () => p.getStatus('ltx/text-to-video/ltx-2-5-fast/a/../b'))
  out.ltx = cases
}

// 7. ai-video-generation-minimax
{
  const noKey = createMiniMaxVid({ apiKey: '' })
  const p = createMiniMaxVid({ apiKey: 'mmv-key', baseUrl: 'https://mmv.invalid/' })
  const pMax = createMiniMaxVid({
    apiKey: 'mmv-key',
    baseUrl: 'https://mmv.invalid/',
    defaultModel: 'MiniMax-H3-Max',
    promptExpansionMode: 'auto',
  })
  const cases = { name: p.name }
  cases.noKey = await runHttp([], () => noKey.generate({ prompt: 'hi' }))
  cases.badModel = await runHttp([], () => p.generate({ model: 'bad', prompt: 'hi' }))
  cases.expansionWrongModel = await runHttp([], () =>
    pMax.generate({ model: 'MiniMax-H3', prompt: 'hi' }),
  )
  cases.liteImageRejected = await runHttp([], () =>
    p.generate({ model: 'MiniMax-H3-Lite', prompt: 'hi', image: pngB64 }),
  )
  cases.res480OnH3Rejected = await runHttp([], () =>
    p.generate({ model: 'MiniMax-H3', prompt: 'hi', resolution: '854x480' }),
  )
  cases.res2kOnLiteRejected = await runHttp([], () =>
    p.generate({ model: 'MiniMax-H3-Lite', prompt: 'hi', resolution: '2560x1440' }),
  )
  cases.durationTooShort = await runHttp([], () =>
    pMax.generate({ prompt: 'hi', durationSeconds: 4 }),
  )
  cases.textToVideo = await runHttp([{ status: 200, json: { task_id: 'task_001' } }], () =>
    p.generate({ prompt: 'sunrise over mountains', width: 2560, height: 1440, durationSeconds: 8 }),
  )
  cases.imageToVideoMax = await runHttp([{ status: 200, json: { task_id: 'task_002' } }], () =>
    pMax.generate({ prompt: 'camera pan', image: jpegB64, durationSeconds: 6 }),
  )
  cases.statusSucceeded = await runHttp(
    [
      {
        status: 200,
        json: {
          task: {
            id: 'task_001',
            status: 'succeeded',
            model: 'MiniMax-H3',
            created_at: 1700000000,
            updated_at: 1700000060,
            duration: 8,
            content: { url: 'https://cdn.invalid/mm.mp4' },
          },
        },
      },
    ],
    () => p.getStatus('task_001'),
  )
  cases.statusCancelled = await runHttp(
    [
      {
        status: 200,
        json: { task: { id: 'task_002', status: 'cancelled', updated_at: 1700000050 } },
      },
    ],
    () => p.getStatus('task_002'),
  )
  cases.badTaskId = await runHttp([], () => p.getStatus('a/%2e%2e/b'))
  out.minimaxVid = cases
}

process.stdout.write(JSON.stringify(out))
