import * as kandinsky from '@molecule/api-ai-video-generation-kandinsky'
import * as ltx from '@molecule/api-ai-video-generation-ltx'
import * as minimax from '@molecule/api-ai-video-generation-minimax'
import { decode } from './media-form.mjs'

const pngB64 = 'iVBORw0KGgo='
const jpgB64 = '/9j/4AAQ'
const webpB64 = 'UklGRgAAAABXRUJQ'
const mp4Bytes = [0, 0, 0, 24, 102, 116, 121, 112]
const traces = { kandinsky: [], ltx: [], minimax: [] }

async function decodeBody(body) {
  if (body === undefined || body === null) return null
  if (body instanceof Uint8Array) return Array.from(body)
  return decode(body)
}

function captureError(error) {
  return {
    error: error.message,
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
    ...(error.errorKey !== undefined ? { errorKey: error.errorKey } : {}),
  }
}

function projectResult(res) {
  if (res?.result?.data instanceof Uint8Array) {
    return { ...res, result: { ...res.result, data: Array.from(res.result.data) } }
  }
  return res
}

async function runOps(bucket, vendor, config, ops, replies) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const [status, data] = replies[calls.length]
    calls.push([
      String(url),
      init.method ?? 'GET',
      Object.fromEntries(new Headers(init.headers)),
      await decodeBody(init.body),
    ])
    if (status === 0) throw new Error('network down')
    const body = Array.isArray(data)
      ? new Uint8Array(data)
      : typeof data === 'string'
        ? data
        : JSON.stringify(data)
    return new Response(body, { status })
  }
  const provider = vendor.createProvider(config)
  const outcomes = []
  for (const [method, arg] of ops) {
    try {
      outcomes.push({ result: projectResult(await provider[method](arg)) })
    } catch (error) {
      outcomes.push(captureError(error))
    }
  }
  traces[bucket].push({ config, ops, replies, calls, outcomes })
}

// --- Kandinsky ---
await runOps(
  'kandinsky',
  kandinsky,
  { baseUrl: 'https://kan.test/v1/' },
  [
    ['generate', { prompt: 'ocean waves' }],
    [
      'generate',
      {
        prompt: 'fox running',
        width: 481,
        height: 100,
        durationSeconds: 5,
        fps: 24,
        negativePrompt: 'blur',
        seed: 7,
        generateAudio: false,
        image: jpgB64,
      },
    ],
    [
      'generate',
      {
        prompt: 'base run',
        model: 'kandinskylab/Kandinsky-6.0-Pro-5s-Diffusers',
        resolution: '1280x720',
        steps: 50,
        guidanceScale: 5,
        image: webpB64,
      },
    ],
    ['getStatus', 'job-1'],
    ['getStatus', 'job-1'],
    ['getStatus', 'job-1'],
    ['getStatus', 'job-2'],
    ['getStatus', 'job-3'],
  ],
  [
    [200, { id: 'job-1', created_at: 1700000000 }],
    [200, { id: 'job-2', created_at: '2026-01-01T00:00:00Z' }],
    [200, { id: 'job-3' }],
    [200, { id: 'job-1', status: 'queued', created_at: 1700000000 }],
    [200, { id: 'job-1', status: 'in_progress' }],
    [
      200,
      {
        id: 'job-1',
        status: 'completed',
        model: 'm1',
        created_at: 1700000000,
        completed_at: 1700000100,
        media_type: 'video/mp4',
        duration_s: 5,
        expires_at: 1700003600,
      },
    ],
    [200, { id: 'job-2', status: 'failed', error: { code: 'oom_err', message: 'secret' } }],
    [200, { id: 'job-3', status: 'mystery' }],
  ],
)
await runOps(
  'kandinsky',
  kandinsky,
  { baseUrl: 'https://kan.test', apiKey: 'kan-secret' },
  [
    ['getStatus', 'job-auth'],
    ['getStatus', 'job-auth'],
  ],
  [
    [200, { id: 'job-auth', status: 'completed', duration_s: 5 }],
    [200, mp4Bytes],
    [200, { id: 'job-auth', status: 'completed', duration_s: 5 }],
  ],
)
await runOps(
  'kandinsky',
  kandinsky,
  { baseUrl: 'https://kan.test' },
  [
    ['generate', { prompt: 'bad', guidanceScale: 5 }],
    ['getStatus', '../etc'],
    ['getStatus', 'a/%2e%2e/b'],
    ['generate', { prompt: 'bad id' }],
    ['generate', { prompt: 'err' }],
    ['generate', { prompt: 'nonjson' }],
    ['generate', { prompt: 'net' }],
  ],
  [
    [200, { id: '..' }],
    [503, { error: { code: 'engine_init' } }],
    [200, 'not-json'],
    [0, ''],
  ],
)
await runOps('kandinsky', kandinsky, { baseUrl: '' }, [['generate', { prompt: 'no url' }]], [])

// --- LTX ---
await runOps(
  'ltx',
  ltx,
  { apiKey: 'ltx-key', baseUrl: 'https://ltx.test/' },
  [
    ['generate', { prompt: 'eagle' }],
    [
      'generate',
      {
        prompt: 'city',
        model: 'ltx-2-3-pro',
        durationSeconds: 7.6,
        width: 1920,
        height: 1080,
        fps: 24.2,
        generateAudio: true,
        cameraMotion: 'dolly_in',
      },
    ],
    ['generate', { prompt: 'img url', image: 'https://cdn.test/a.png' }],
    ['generate', { prompt: 'img bytes', image: pngB64 }],
    ['getStatus', 'ltx/text-to-video/ltx-2-5-fast/abc'],
    ['getStatus', 'ltx/text-to-video/ltx-2-5-fast/abc'],
    ['getStatus', 'ltx/text-to-video/ltx-2-5-fast/bad'],
    ['getStatus', 'ltx/text-to-video/ltx-2-5-fast/nourl'],
    ['getStatus', 'ltx/text-to-video/ltx-2-5-fast/weird'],
  ],
  [
    [202, { id: 'abc', created_at: '2026-01-01T00:00:00Z' }],
    [202, { id: 'def' }],
    [202, { id: 'img1' }],
    [
      200,
      {
        upload_url: 'https://s3.test/put',
        storage_uri: 'ltx:stored/1',
        required_headers: { 'x-amz-acl': 'private' },
      },
    ],
    [200, ''],
    [202, { id: 'img2' }],
    [200, { id: 'abc', status: 'processing', created_at: '2026-01-01T00:00:00Z' }],
    [
      200,
      {
        id: 'abc',
        status: 'completed',
        completed_at: '2026-01-01T00:01:00Z',
        result: { video_url: 'https://cdn.test/v.mp4' },
      },
    ],
    [
      200,
      {
        id: 'bad',
        status: 'failed',
        error: { type: 'content_filtered_error', message: 'blocked' },
      },
    ],
    [200, { id: 'nourl', status: 'completed', result: {} }],
    [200, { id: 'weird', status: 'unknown' }],
  ],
)
await runOps(
  'ltx',
  ltx,
  { apiKey: 'ltx-key', baseUrl: 'https://ltx.test' },
  [
    ['generate', { prompt: 'x', model: 'bad-model' }],
    ['generate', { prompt: 'x', model: 'ltx-2-3-fast' }],
    ['generate', { prompt: 'x', resolution: '720p' }],
    ['generate', { prompt: 'x', cameraMotion: 'zoom' }],
    ['getStatus', 'bare-id'],
    ['getStatus', 'ltx/text-to-video/ltx-2-5-fast/..'],
    ['generate', { prompt: 'pay' }],
    ['generate', { prompt: 'badid' }],
  ],
  [
    [402, { error: { type: 'insufficient_funds_error', message: 'no credits' } }],
    [202, { id: 'a?b' }],
  ],
)
await runOps('ltx', ltx, { apiKey: '' }, [['generate', { prompt: 'nokey' }]], [])

// --- MiniMax ---
await runOps(
  'minimax',
  minimax,
  { apiKey: 'mm-key', baseUrl: 'https://mm.test/' },
  [
    ['generate', { prompt: 'basketball' }],
    ['generate', { prompt: '2k wide', resolution: '2560x1440', durationSeconds: 8 }],
    ['generate', { prompt: 'portrait', width: 1080, height: 1920 }],
    ['generate', { prompt: 'i2v', image: jpgB64 }],
    ['getStatus', 'task-1'],
    ['getStatus', 'task-1'],
    ['getStatus', 'task-1'],
    ['getStatus', 'task-2'],
    ['getStatus', 'task-3'],
    ['getStatus', 'task-4'],
  ],
  [
    [200, { task_id: 'task-1' }],
    [200, { task_id: 'task-2' }],
    [200, { task_id: 'task-3' }],
    [200, { task_id: 'task-4' }],
    [
      200,
      { task: { id: 'task-1', status: 'queued', model: 'MiniMax-H3', created_at: 1700000000 } },
    ],
    [200, { task: { id: 'task-1', status: 'running', updated_at: 1700000050 } }],
    [
      200,
      {
        task: {
          id: 'task-1',
          status: 'succeeded',
          model: 'MiniMax-H3',
          created_at: 1700000000,
          updated_at: 1700000100,
          duration: 5,
          content: { url: 'https://cdn.mm.test/out.mp4' },
        },
      },
    ],
    [
      200,
      {
        task: {
          id: 'task-2',
          status: 'failed',
          updated_at: 1700000200,
          error: { code: 0, message: 'safety' },
        },
      },
    ],
    [200, { task: { id: 'task-3', status: 'cancelled' } }],
    [200, { task: null }],
  ],
)
await runOps(
  'minimax',
  minimax,
  { apiKey: 'mm-key', baseUrl: 'https://mm.test', promptExpansionMode: 'quality' },
  [
    ['generate', { prompt: 'max ok', model: 'MiniMax-H3-Max', durationSeconds: 5 }],
    ['generate', { prompt: 'max bad', model: 'MiniMax-H3' }],
  ],
  [[200, { task_id: 'task-max' }]],
)
await runOps(
  'minimax',
  minimax,
  { apiKey: 'mm-key', baseUrl: 'https://mm.test' },
  [
    ['generate', { prompt: 'x', model: 'Unknown' }],
    ['generate', { prompt: 'x', model: 'MiniMax-H3-Max', durationSeconds: 4 }],
    ['generate', { prompt: 'x', durationSeconds: 16 }],
    ['generate', { prompt: 'x', model: 'MiniMax-H3-Highspeed', resolution: '2560x1440' }],
    ['generate', { prompt: 'x', model: 'MiniMax-H3', resolution: '854x480' }],
    ['generate', { prompt: 'x', model: 'MiniMax-H3-Lite', image: 'mm_file:123' }],
    ['getStatus', 'bad/..'],
    ['generate', { prompt: 'err' }],
    ['generate', { prompt: 'noid' }],
  ],
  [
    [429, { error: { code: 0 }, base_resp: { status_msg: 'rate limited' } }],
    [200, { base_resp: { status_msg: 'quota empty' } }],
  ],
)
await runOps('minimax', minimax, { apiKey: '' }, [['generate', { prompt: 'nokey' }]], [])

console.log(JSON.stringify(traces))
