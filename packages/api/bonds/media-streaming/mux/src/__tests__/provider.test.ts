/**
 * Tests for the Mux `StreamingProvider` implementation.
 */
import { readFile } from 'node:fs/promises'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { StreamingProvider, TranscodeProfile } from '@molecule/api-media-streaming'

import { MuxApiError, MuxInvalidResponseError, MuxUploadError } from '../errors.js'
import { createProvider, provider } from '../provider.js'
import type { MuxConfig } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

vi.mock('node:fs/promises', () => ({ readFile: vi.fn() }))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const API = 'https://api.mux.com/video/v1'
const UPLOAD_URL =
  'https://storage.googleapis.com/video-storage-us-east1-uploads/upload123?Signature=x'
const MASTER_URL = 'https://stream.mux.com/play123.m3u8'
const RENDITION_HIGH =
  'https://manifest-gce-us-east1-production.fastly.mux.com/tok/rendition-high.m3u8'

/**
 * Builds a JSON response the way Mux answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Builds a plain-text response.
 * @param body - Response text.
 * @param status - HTTP status. Defaults to 200.
 * @returns The response.
 */
const textResponse = (body: string, status = 200): Response => new Response(body, { status })

/**
 * Lists the URLs fetched so far.
 * @returns One URL per fetch call, in order.
 */
const fetchedUrls = (): string[] => mockFetch.mock.calls.map(([input]) => String(input))

/**
 * Reads one recorded fetch call.
 * @param index - Zero-based call index.
 * @returns The init, headers and parsed JSON body of that call.
 */
const call = (
  index: number,
): { init: RequestInit | undefined; headers: Headers; json: unknown } => {
  const recorded = mockFetch.mock.calls[index]
  if (!recorded) throw new Error(`fetch call ${index} was not made`)
  const [, init] = recorded
  return {
    init,
    headers: new Headers(init?.headers),
    json: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}

/**
 * Captures the rejection of a promise.
 * @param promise - The promise expected to reject.
 * @returns The rejection reason.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

const assetData = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'asset123',
  status: 'preparing',
  created_at: '1607452572',
  playback_ids: [{ id: 'play123', policy: 'public' }],
  ...overrides,
})

const uploadData = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'upload123',
  status: 'waiting',
  url: UPLOAD_URL,
  ...overrides,
})

const MASTER_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"',
  'https://manifest-gce-us-east1-production.fastly.mux.com/tok/rendition-low.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=4500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
  RENDITION_HIGH,
  '',
].join('\n')

const MEDIA_PLAYLIST = [
  '#EXTM3U',
  '#EXT-X-TARGETDURATION:5',
  '#EXT-X-PLAYLIST-TYPE:VOD',
  '#EXTINF:5.0,',
  'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/0.ts',
  '#EXTINF:5.0,',
  'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/1.ts',
  '#EXTINF:2.5,',
  'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/2.ts',
  '#EXT-X-ENDLIST',
  '',
].join('\n')

/**
 * Queues the asset + playlist responses that resolve a ready stream's segments.
 * @param media - Media playlist text. Defaults to three Mux CDN segments.
 */
const queueReadyStream = (media = MEDIA_PLAYLIST): void => {
  mockFetch
    .mockResolvedValueOnce(
      jsonResponse(200, { data: assetData({ status: 'ready', duration: 12.5 }) }),
    )
    .mockResolvedValueOnce(textResponse(MASTER_PLAYLIST))
    .mockResolvedValueOnce(textResponse(media))
}

/**
 * Queues the direct-upload flow: create upload, PUT bytes, one waiting poll,
 * asset created, then the asset lookup.
 */
const queueUploadFlow = (): void => {
  mockFetch
    .mockResolvedValueOnce(jsonResponse(201, { data: uploadData() }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(jsonResponse(200, { data: uploadData() }))
    .mockResolvedValueOnce(
      jsonResponse(200, { data: uploadData({ status: 'asset_created', asset_id: 'asset123' }) }),
    )
    .mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))
}

const PROFILES: TranscodeProfile[] = [
  { name: '720p', width: 1280, height: 720, videoBitrate: 2_500_000, audioBitrate: 128_000 },
  { name: '1080p', width: 1920, height: 1080, videoBitrate: 5_000_000, audioBitrate: 192_000 },
]

describe('Mux streaming provider', () => {
  const originalEnv = process.env
  const fastConfig: MuxConfig = { pollIntervalMs: 0 }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.MUX_TOKEN_ID = 'test-token-id'
    process.env.MUX_TOKEN_SECRET = 'test-token-secret'
    delete process.env.MUX_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('provider shape', () => {
    it('exports a default provider implementing the core interface plus getStream/deleteStream', () => {
      const core: StreamingProvider = provider
      for (const method of [
        'createStream',
        'transcode',
        'generateManifest',
        'getSegment',
        'getStream',
        'deleteStream',
      ] as const) {
        expect(provider[method]).toBeInstanceOf(Function)
      }
      expect(core.generateManifest([], {})).toContain('#EXTM3U')
    })

    it('creates independent providers without touching the network', () => {
      const p = createProvider({ videoQuality: 'plus', segmentCacheTtlMs: 0 })
      expect(p).not.toBe(provider)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('createStream', () => {
    it('ingests a public URL via POST /assets and returns a processing HLS manifest', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      const manifest = await createProvider(fastConfig).createStream(
        'https://cdn.example.com/intro.mp4',
      )

      expect(fetchedUrls()).toEqual([`${API}/assets`])
      expect(call(0).json).toEqual({
        inputs: [{ url: 'https://cdn.example.com/intro.mp4' }],
        playback_policies: ['public'],
      })
      expect(manifest).toEqual({
        id: 'asset123',
        protocol: 'hls',
        manifestUri: MASTER_URL,
        duration: 0,
        segments: [],
        status: 'processing',
        playbackId: 'play123',
      })
    })

    it('applies videoQuality and maxResolutionTier from config', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      await createProvider({ videoQuality: 'premium', maxResolutionTier: '1440p' }).createStream(
        'https://cdn.example.com/intro.mp4',
      )

      expect(call(0).json).toEqual({
        inputs: [{ url: 'https://cdn.example.com/intro.mp4' }],
        playback_policies: ['public'],
        video_quality: 'premium',
        max_resolution_tier: '1440p',
      })
    })

    it('uploads a Buffer through a direct upload and waits for the asset', async () => {
      queueUploadFlow()
      const bytes = Buffer.from('fake-video-bytes')

      const manifest = await createProvider(fastConfig).createStream(bytes, { protocol: 'hls' })

      expect(fetchedUrls()).toEqual([
        `${API}/uploads`,
        UPLOAD_URL,
        `${API}/uploads/upload123`,
        `${API}/uploads/upload123`,
        `${API}/assets/asset123`,
      ])
      expect(call(0).json).toEqual({ new_asset_settings: { playback_policies: ['public'] } })
      const put = call(1)
      expect(put.init?.method).toBe('PUT')
      expect(put.headers.get('authorization')).toBeNull()
      expect(Buffer.from(put.init?.body as Uint8Array).equals(bytes)).toBe(true)
      expect(manifest.id).toBe('asset123')
      expect(manifest.status).toBe('processing')
      expect(manifest.manifestUri).toBe(MASTER_URL)
    })

    it('reads a local absolute path from disk and uploads it', async () => {
      vi.mocked(readFile).mockResolvedValueOnce(Buffer.from('file-bytes'))
      queueUploadFlow()

      const manifest = await createProvider(fastConfig).createStream('/srv/media/intro.mp4')

      expect(readFile).toHaveBeenCalledWith('/srv/media/intro.mp4')
      expect(Buffer.from(call(1).init?.body as Uint8Array).toString('utf8')).toBe('file-bytes')
      expect(manifest.id).toBe('asset123')
    })

    it('rejects an empty file without calling Mux', async () => {
      vi.mocked(readFile).mockResolvedValueOnce(Buffer.alloc(0))

      await expect(createProvider(fastConfig).createStream('/srv/media/empty.mp4')).rejects.toThrow(
        /is empty/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      'relative/video.mp4',
      'file:///etc/passwd',
      'mux://assets/abc',
      'data:video/mp4;base64,AA',
    ])('rejects the input %s without reading files or calling Mux', async (input) => {
      await expect(createProvider(fastConfig).createStream(input)).rejects.toThrow(
        /Invalid media input/,
      )
      expect(readFile).not.toHaveBeenCalled()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an empty Buffer', async () => {
      await expect(createProvider(fastConfig).createStream(Buffer.alloc(0))).rejects.toThrow(
        /Buffer is empty/,
      )
    })

    it('refuses DASH, since Mux delivers HLS only', async () => {
      await expect(
        createProvider(fastConfig).createStream('https://cdn.example.com/a.mp4', {
          protocol: 'dash',
        }),
      ).rejects.toThrow(/HLS only/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('surfaces a failed upload as MuxUploadError', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(201, { data: uploadData() }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(
          jsonResponse(200, {
            data: uploadData({ status: 'errored', error: { message: 'Unsupported file' } }),
          }),
        )

      const error = await rejectionOf(createProvider(fastConfig).createStream(Buffer.from('x')))

      expect(error).toBeInstanceOf(MuxUploadError)
      expect(String((error as Error).message)).toContain('Unsupported file')
    })

    it('gives up after assetWaitTimeoutMs', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(201, { data: uploadData() }))
        .mockResolvedValueOnce(new Response(null, { status: 200 }))
        .mockResolvedValueOnce(jsonResponse(200, { data: uploadData() }))

      const error = await rejectionOf(
        createProvider({ pollIntervalMs: 0, assetWaitTimeoutMs: 0 }).createStream(Buffer.from('x')),
      )

      expect(error).toBeInstanceOf(MuxUploadError)
      expect((error as MuxUploadError).status).toBe('wait_timeout')
    })

    it('refuses a non-https upload URL returned by the API', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, { data: uploadData({ url: 'http://uploads.example.com/x' }) }),
      )

      await expect(createProvider(fastConfig).createStream(Buffer.from('x'))).rejects.toThrow(
        /Mux upload URL must be an https URL/,
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('surfaces a vendor error from asset creation with telemetry', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          error: { type: 'invalid_parameters', messages: ['input is invalid'] },
        }),
      )

      const error = await rejectionOf(
        createProvider(fastConfig).createStream('https://cdn.example.com/a.mp4'),
      )

      expect(error).toBeInstanceOf(MuxApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'createAsset',
        error: { name: 'MuxHttp400' },
      })
    })

    it('throws config.notConfigured before any request when credentials are missing', async () => {
      delete process.env.MUX_TOKEN_SECRET

      await expect(
        createProvider(fastConfig).createStream('https://cdn.example.com/a.mp4'),
      ).rejects.toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('explains how to fix an asset that has no public playback ID', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, {
          data: assetData({ playback_ids: [{ id: 'sig1', policy: 'signed' }] }),
        }),
      )

      await expect(
        createProvider(fastConfig).createStream('https://cdn.example.com/a.mp4'),
      ).rejects.toThrow(/no public playback ID .*playback-ids/)
    })

    it('builds manifest URLs from a configured stream base URL', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      const manifest = await createProvider({
        streamBaseUrl: 'http://localhost:4010/stream',
      }).createStream('https://cdn.example.com/a.mp4')

      expect(manifest.manifestUri).toBe('http://localhost:4010/stream/play123.m3u8')
    })
  })

  describe('transcode', () => {
    it('creates one asset with a covering tier and returns capped variant URLs', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      const result = await createProvider(fastConfig).transcode(
        'https://cdn.example.com/intro.mp4',
        PROFILES,
      )

      expect(call(0).json).toEqual({
        inputs: [{ url: 'https://cdn.example.com/intro.mp4' }],
        playback_policies: ['public'],
        max_resolution_tier: '1080p',
      })
      expect(result).toEqual({
        id: 'asset123',
        masterManifestUri: MASTER_URL,
        variants: [
          {
            profile: '720p',
            uri: `${MASTER_URL}?max_resolution=720p`,
            width: 1280,
            height: 720,
            bitrate: 2_500_000,
          },
          {
            profile: '1080p',
            uri: `${MASTER_URL}?max_resolution=1080p`,
            width: 1920,
            height: 1080,
            bitrate: 5_000_000,
          },
        ],
      })
    })

    it.each([
      [{ width: 2560, height: 1440 }, '1440p', '1440p'],
      [{ width: 3840, height: 2160 }, '2160p', '2160p'],
      [{ width: 1080, height: 1920 }, '1080p', '1080p'],
      [{ width: 1067, height: 600 }, '1080p', '540p'],
      [{ width: 200, height: 100 }, '1080p', '270p'],
    ])('maps a %o profile to tier %s and max_resolution %s', async (size, tier, cap) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: assetData() }))

      const result = await createProvider(fastConfig).transcode('https://cdn.example.com/a.mp4', [
        { name: 'custom', ...size, videoBitrate: 1_000_000, audioBitrate: 96_000 },
      ])

      expect(call(0).json).toMatchObject({ max_resolution_tier: tier })
      expect(result.variants[0]?.uri).toBe(`${MASTER_URL}?max_resolution=${cap}`)
    })

    it('uploads a Buffer the same way createStream does', async () => {
      queueUploadFlow()

      const result = await createProvider(fastConfig).transcode(Buffer.from('bytes'), PROFILES)

      expect(call(0).json).toEqual({
        new_asset_settings: { playback_policies: ['public'], max_resolution_tier: '1080p' },
      })
      expect(result.id).toBe('asset123')
    })

    it.each([
      ['no profiles', []],
      ['a quoted name', [{ ...PROFILES[0], name: 'bad"name' }]],
      ['a zero width', [{ ...PROFILES[0], width: 0 }]],
      ['a fractional height', [{ ...PROFILES[0], height: 720.5 }]],
      ['a zero bitrate', [{ ...PROFILES[0], videoBitrate: 0 }]],
    ])('rejects %s without calling Mux', async (_label, profiles) => {
      await expect(
        createProvider(fastConfig).transcode(
          'https://cdn.example.com/a.mp4',
          profiles as TranscodeProfile[],
        ),
      ).rejects.toThrow(/Invalid transcode profile/)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('generateManifest', () => {
    it('generates an HLS media playlist with a spec-valid target duration', () => {
      const playlist = createProvider().generateManifest(
        [
          { index: 0, duration: 4, uri: '/media/asset123/0.ts' },
          { index: 1, duration: 6.4, uri: '/media/asset123/1.ts' },
        ],
        { segmentDuration: 5 },
      )

      expect(playlist).toBe(
        [
          '#EXTM3U',
          '#EXT-X-VERSION:3',
          '#EXT-X-TARGETDURATION:7',
          '#EXT-X-MEDIA-SEQUENCE:0',
          '#EXT-X-PLAYLIST-TYPE:VOD',
          '#EXTINF:4.000000,',
          '/media/asset123/0.ts',
          '#EXTINF:6.400000,',
          '/media/asset123/1.ts',
          '#EXT-X-ENDLIST',
          '',
        ].join('\n'),
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getSegment', () => {
    it('resolves the highest-bandwidth rendition and returns the segment bytes', async () => {
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(new Response(Buffer.from('segment-1-bytes')))

      const data = await createProvider().getSegment('asset123', 1)

      expect(data.toString('utf8')).toBe('segment-1-bytes')
      expect(fetchedUrls()).toEqual([
        `${API}/assets/asset123`,
        MASTER_URL,
        RENDITION_HIGH,
        'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/1.ts',
      ])
      const playlistCall = call(1)
      expect(playlistCall.headers.get('authorization')).toBeNull()
      expect(playlistCall.init?.redirect).toBe('manual')
    })

    it('reuses the resolved segment list within the cache TTL', async () => {
      const p = createProvider()
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(new Response('seg0'))
      await p.getSegment('asset123', 0)

      mockFetch.mockResolvedValueOnce(new Response('seg2'))
      const data = await p.getSegment('asset123', 2)

      expect(data.toString('utf8')).toBe('seg2')
      expect(mockFetch).toHaveBeenCalledTimes(5)
    })

    it('re-resolves every time when the cache is disabled', async () => {
      const p = createProvider({ segmentCacheTtlMs: 0 })
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(new Response('seg0'))
      await p.getSegment('asset123', 0)
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(new Response('seg0'))
      await p.getSegment('asset123', 0)

      expect(mockFetch).toHaveBeenCalledTimes(8)
    })

    it('refuses a stream that is not ready yet', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))

      await expect(createProvider().getSegment('asset123', 0)).rejects.toThrow(
        /not ready \(status: preparing\)/,
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('reports an out-of-range index with the segment count', async () => {
      queueReadyStream()

      await expect(createProvider().getSegment('asset123', 3)).rejects.toThrow(
        /Segment 3 is out of range .* has 3 segments/,
      )
    })

    it.each([
      ['../asset', 0],
      ['asset123', -1],
      ['asset123', 1.5],
    ])('validates stream id %j and index %j before any request', async (streamId, index) => {
      await expect(createProvider().getSegment(streamId, index)).rejects.toThrow(/Invalid/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      [
        'an unexpected host',
        'https://evil.example.com/seg.ts',
        /unexpected host evil\.example\.com/,
      ],
      ['plain http', 'http://chunk.mux.com/seg.ts', /non-https playback URL/],
    ])('refuses a playlist segment on %s', async (_label, segmentUrl, message) => {
      queueReadyStream(['#EXTM3U', '#EXTINF:5.0,', segmentUrl, '#EXT-X-ENDLIST'].join('\n'))

      const error = await rejectionOf(createProvider().getSegment('asset123', 0))

      expect(error).toBeInstanceOf(MuxInvalidResponseError)
      expect(String((error as Error).message)).toMatch(message)
      expect(fetchedUrls()).not.toContain(segmentUrl)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'getSegment',
        error: { name: 'MuxInvalidResponseError' },
      })
    })

    it('follows a redirect to another Mux host', async () => {
      queueReadyStream()
      mockFetch
        .mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { Location: 'https://chunk-alt.mux.com/v1/chunk/0.ts' },
          }),
        )
        .mockResolvedValueOnce(new Response('redirected-bytes'))

      const data = await createProvider().getSegment('asset123', 0)

      expect(data.toString('utf8')).toBe('redirected-bytes')
      expect(fetchedUrls().at(-1)).toBe('https://chunk-alt.mux.com/v1/chunk/0.ts')
    })

    it('refuses a redirect off Mux hosts', async () => {
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest' } }),
      )

      await expect(createProvider().getSegment('asset123', 0)).rejects.toBeInstanceOf(
        MuxInvalidResponseError,
      )
      expect(fetchedUrls()).not.toContain('http://169.254.169.254/latest')
    })

    it('refuses a redirect without a Location header', async () => {
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 302 }))

      await expect(createProvider().getSegment('asset123', 0)).rejects.toThrow(
        /without a Location header/,
      )
    })

    it('stops after too many redirects', async () => {
      queueReadyStream()
      for (let i = 0; i < 4; i += 1) {
        mockFetch.mockResolvedValueOnce(
          new Response(null, {
            status: 302,
            headers: { Location: `https://chunk.mux.com/${i}.ts` },
          }),
        )
      }

      await expect(createProvider().getSegment('asset123', 0)).rejects.toThrow(
        /more than 3 redirects/,
      )
    })

    it('maps a CDN failure to MuxApiError, reports it, and drops the cached list', async () => {
      const p = createProvider()
      queueReadyStream()
      mockFetch.mockResolvedValueOnce(textResponse('gone', 410))

      const error = await rejectionOf(p.getSegment('asset123', 0))

      expect(error).toBeInstanceOf(MuxApiError)
      expect((error as MuxApiError).service).toBe('Mux playback')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'media-streaming-mux',
        operation: 'getSegment',
        error: { name: 'MuxHttp410' },
      })

      queueReadyStream()
      mockFetch.mockResolvedValueOnce(new Response('fresh'))
      await expect(p.getSegment('asset123', 0)).resolves.toEqual(Buffer.from('fresh'))
      expect(fetchedUrls()[4]).toBe(`${API}/assets/asset123`)
    })

    it('rejects a master playlist without variants', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, { data: assetData({ status: 'ready' }) }))
        .mockResolvedValueOnce(textResponse('#EXTM3U\n'))

      await expect(createProvider().getSegment('asset123', 0)).rejects.toThrow(
        /lists no variant streams/,
      )
    })

    it('rejects a media playlist without segments', async () => {
      queueReadyStream('#EXTM3U\n#EXT-X-ENDLIST\n')

      await expect(createProvider().getSegment('asset123', 0)).rejects.toThrow(/lists no segments/)
    })

    it('allows segments on the configured stream host (local mock)', async () => {
      const base = 'http://localhost:4010'
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, { data: assetData({ status: 'ready' }) }))
        .mockResolvedValueOnce(
          textResponse('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n'),
        )
        .mockResolvedValueOnce(textResponse('#EXTM3U\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n'))
        .mockResolvedValueOnce(new Response('local-bytes'))

      const data = await createProvider({ streamBaseUrl: base }).getSegment('asset123', 0)

      expect(data.toString('utf8')).toBe('local-bytes')
      expect(fetchedUrls().slice(1)).toEqual([
        `${base}/play123.m3u8`,
        `${base}/low/index.m3u8`,
        `${base}/low/seg0.ts`,
      ])
    })
  })

  describe('getStream', () => {
    it('reports a preparing asset as processing without fetching playlists', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: assetData() }))

      const stream = await createProvider().getStream('asset123')

      expect(stream).toEqual({
        id: 'asset123',
        protocol: 'hls',
        manifestUri: MASTER_URL,
        duration: 0,
        segments: [],
        status: 'processing',
        playbackId: 'play123',
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('lists segments and duration once ready', async () => {
      queueReadyStream()

      const stream = await createProvider().getStream('asset123')

      expect(stream.status).toBe('ready')
      expect(stream.duration).toBe(12.5)
      expect(stream.segments).toEqual([
        {
          index: 0,
          duration: 5,
          uri: 'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/0.ts',
        },
        {
          index: 1,
          duration: 5,
          uri: 'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/1.ts',
        },
        {
          index: 2,
          duration: 2.5,
          uri: 'https://chunk-gce-us-east1-production.edgemv.mux.com/v1/chunk/2.ts',
        },
      ])
    })

    it('reports an errored asset as error', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          data: assetData({
            status: 'errored',
            errors: { type: 'invalid_input', messages: ['x'] },
          }),
        }),
      )

      await expect(createProvider().getStream('asset123')).resolves.toMatchObject({
        status: 'error',
      })
    })

    it('primes the getSegment cache', async () => {
      const p = createProvider()
      queueReadyStream()
      await p.getStream('asset123')
      mockFetch.mockResolvedValueOnce(new Response('seg1'))

      await p.getSegment('asset123', 1)

      expect(mockFetch).toHaveBeenCalledTimes(4)
    })
  })

  describe('deleteStream', () => {
    it('deletes the asset and forgets its cached segments', async () => {
      const p = createProvider()
      queueReadyStream()
      await p.getStream('asset123')

      mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
      await expect(p.deleteStream('asset123')).resolves.toBeUndefined()
      expect(fetchedUrls()[3]).toBe(`${API}/assets/asset123`)
      expect(call(3).init?.method).toBe('DELETE')

      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, { error: { type: 'not_found', messages: [] } }),
      )
      await expect(p.getSegment('asset123', 0)).rejects.toBeInstanceOf(MuxApiError)
      expect(fetchedUrls()[4]).toBe(`${API}/assets/asset123`)
    })
  })
})
