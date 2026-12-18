import type * as Dns from 'node:dns'
import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type * as Https from 'node:https'
import type { AddressInfo } from 'node:net'
import type { LookupFunction } from 'node:net'
import net from 'node:net'
import { Readable } from 'node:stream'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_AVATAR_LENGTH } from '../../schema.js'

/** What a name resolves to. A test answers for each host it names. */
const answers = vi.fn()
vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof Dns & { default: typeof Dns }>()
  return {
    ...actual,
    default: { ...actual.default, promises: { ...actual.default.promises, lookup: answers } },
  }
})

/** The request. A test decides what each request answers. */
const mockGet = vi.fn()
vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof Https>()
  return { ...actual, get: mockGet }
})

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

const { fetchAvatarDataUri } = await import('../fetchAvatarDataUri.js')

/** The largest body the fetcher keeps. */
const MAX_BYTES = Math.floor(((MAX_AVATAR_LENGTH - 64) * 3) / 4)

const PUBLIC = [{ address: '93.184.216.34', family: 4 }]
const AVATAR = 'https://avatars.example.com/photo.png'
const IMAGE = [Buffer.from([1, 2, 3])]

type Head = { statusCode: number; headers: Record<string, string>; body?: Buffer[] }

/** One response from the stand-in server. */
const head = (statusCode: number, headers: Record<string, string>, body = IMAGE): Head => ({
  statusCode,
  headers,
  body,
})

const image = (headers: Record<string, string> = { 'content-type': 'image/png' }): Head =>
  head(200, headers)

/** What the stand-in server answers next. */
const next = vi.fn<() => Head>()

/** Every URL the fetcher requested, in order. */
const requested: URL[] = []

beforeEach(() => {
  answers.mockReset()
  answers.mockResolvedValue(PUBLIC)
  next.mockReset()
  next.mockImplementation(image)
  requested.length = 0
  mockGet.mockReset()
  mockGet.mockImplementation(
    (target: URL, _options: unknown, callback: (response: IncomingMessage) => void) => {
      requested.push(target)
      const request = new EventEmitter() as EventEmitter & { end: () => void }
      request.end = () => {}
      queueMicrotask(() => {
        const { statusCode, headers, body = [] } = next()
        const response = Readable.from(body) as Readable & {
          statusCode: number
          headers: Record<string, string>
        }
        response.statusCode = statusCode
        response.headers = headers
        callback(response as unknown as IncomingMessage)
      })
      return request
    },
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

/** The lookup the first request was dialed with. */
const dialedWith = (): LookupFunction =>
  (mockGet.mock.calls[0]![1] as { lookup: LookupFunction }).lookup

describe('fetchAvatarDataUri', () => {
  it('inlines a public https image as a data URI', async () => {
    expect(await fetchAvatarDataUri(AVATAR)).toBe(
      `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}`,
    )
    expect(requested.map((url) => url.href)).toEqual([AVATAR])
  })

  it('EXPLOIT BLOCKED: dials the address that was judged, never the name again', async () => {
    // A name whose records change between the check and the connection has nothing left to answer.
    await fetchAvatarDataUri(AVATAR)
    const lookup = dialedWith()
    const one = await new Promise<unknown>((done) =>
      lookup('avatars.example.com', {}, (_error, address, family) => done({ address, family })),
    )
    expect(one).toEqual({ address: '93.184.216.34', family: 4 })
    const every = await new Promise<unknown>((done) =>
      lookup('avatars.example.com', { all: true }, (_error, list) => done(list)),
    )
    expect(every).toEqual(PUBLIC)
    // …and the name was judged before anything was requested.
    expect(answers.mock.invocationCallOrder[0]!).toBeLessThan(mockGet.mock.invocationCallOrder[0]!)
    expect(answers).toHaveBeenCalledWith(
      'avatars.example.com',
      expect.objectContaining({ all: true }),
    )
  })

  it('refuses plain-http URLs', async () => {
    expect(await fetchAvatarDataUri('http://avatars.example.com/photo.png')).toBeUndefined()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it.each([
    'https://localhost/x.png',
    'https://foo.localhost/x.png',
    'https://foo.internal/x.png',
    'https://printer.local/x.png',
    'https://router.home.arpa/x.png',
    'https://10.0.0.5/x.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/x.png',
    'https://[fd00::1]/x.png',
    'https://[fe80::1]/x.png',
    // An IPv4 address written inside an IPv6 one reaches that IPv4 address.
    'https://[::ffff:7f00:1]/x.png',
    'https://[64:ff9b::7f00:1]/x.png',
    'https://[2002:7f00:1::]/x.png',
  ])('refuses a local name or an address that is not public: %s', async (url) => {
    expect(await fetchAvatarDataUri(url)).toBeUndefined()
    expect(mockGet, url).not.toHaveBeenCalled()
  })

  it('refuses a name with any address that is not public among its answers', async () => {
    answers.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.10', family: 4 },
    ])
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('refuses a name that does not resolve', async () => {
    answers.mockRejectedValue(
      Object.assign(new Error('getaddrinfo ENOTFOUND'), {
        code: 'ENOTFOUND',
      }),
    )
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
    expect(mockGet).not.toHaveBeenCalled()
  })

  it('EXPLOIT BLOCKED: requests the target of a redirect only after judging it', async () => {
    // A redirect is a new request. Judging it after the response arrives would send it.
    answers.mockImplementation((host: string) =>
      Promise.resolve(
        host === 'rebind.example.com' ? [{ address: '10.0.0.1', family: 4 }] : PUBLIC,
      ),
    )
    for (const location of [
      'http://avatars.example.com/photo.png',
      'https://10.0.0.5/photo.png',
      'https://[::1]/photo.png',
      'https://printer.local/photo.png',
      'https://rebind.example.com/photo.png',
    ]) {
      requested.length = 0
      next.mockReset()
      next.mockReturnValueOnce(head(302, { location }))
      expect(await fetchAvatarDataUri(AVATAR), location).toBeUndefined()
      expect(
        requested.map((url) => url.href),
        location,
      ).toEqual([AVATAR])
    }
  })

  it('follows a redirect to another public server, judging that server too', async () => {
    answers.mockImplementation((host: string) =>
      Promise.resolve(
        host === 'cdn.example.com'
          ? [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]
          : PUBLIC,
      ),
    )
    next.mockReturnValueOnce(head(301, { location: 'https://cdn.example.com/other.png' }))
    expect(await fetchAvatarDataUri(AVATAR)).toMatch(/^data:image\/png;base64,/)
    expect(requested.map((url) => url.href)).toEqual([AVATAR, 'https://cdn.example.com/other.png'])
    const second = mockGet.mock.calls[1]![1] as { lookup: LookupFunction }
    const dialed = await new Promise<unknown>((done) =>
      second.lookup('cdn.example.com', {}, (_error, address, family) => done({ address, family })),
    )
    expect(dialed).toEqual({ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 })
  })

  it('resolves a relative redirect against the URL that gave it', async () => {
    next.mockReturnValueOnce(head(302, { location: '/other.png?size=2' }))
    await fetchAvatarDataUri(AVATAR)
    expect(requested.map((url) => url.href)).toEqual([
      AVATAR,
      'https://avatars.example.com/other.png?size=2',
    ])
  })

  it('gives up after three redirects', async () => {
    next.mockImplementation(() => head(302, { location: AVATAR }))
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
    expect(requested).toHaveLength(4)
  })

  it('refuses a redirect to something that is not a URL', async () => {
    next.mockReturnValueOnce(head(302, { location: 'https://' }))
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
    expect(requested).toHaveLength(1)
  })

  it('refuses non-image content types', async () => {
    next.mockReturnValueOnce(image({ 'content-type': 'text/html; charset=utf-8' }))
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
  })

  it('refuses an answer that is not a success', async () => {
    next.mockReturnValueOnce(head(404, { 'content-type': 'image/png' }))
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
  })

  it('refuses a body whose declared length is past the limit', async () => {
    next.mockReturnValueOnce(
      image({ 'content-type': 'image/png', 'content-length': String(10 * 1024 * 1024) }),
    )
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
  })

  it('stops reading a body at the limit instead of holding all of it', async () => {
    const limit = Math.floor(((MAX_AVATAR_LENGTH - 64) * 3) / 4)
    next.mockReturnValueOnce(
      image({ 'content-type': 'image/png', 'content-length': String(limit + 1) }),
    )
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()

    // No declared length: the body itself has to be cut off.
    const body = [Buffer.alloc(limit), Buffer.alloc(1)]
    next.mockReturnValueOnce(head(200, { 'content-type': 'image/png' }, body))
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
  })

  it('keeps a body exactly at the limit', async () => {
    const body = [Buffer.alloc(MAX_BYTES)]
    next.mockReturnValueOnce(head(200, { 'content-type': 'image/png' }, body))
    expect(await fetchAvatarDataUri(AVATAR)).toMatch(/^data:image\/png;base64,/)
  })

  it('returns undefined instead of throwing when the request fails', async () => {
    mockGet.mockImplementationOnce(() => {
      const request = new EventEmitter() as EventEmitter & { end: () => void }
      request.end = () => {}
      queueMicrotask(() => request.emit('error', new Error('network down')))
      return request
    })
    expect(await fetchAvatarDataUri(AVATAR)).toBeUndefined()
  })

  it('normalizes the mime from the content type (jpeg with parameters)', async () => {
    next.mockReturnValueOnce(image({ 'content-type': 'image/JPEG; charset=binary' }))
    expect(await fetchAvatarDataUri(AVATAR)).toMatch(/^data:image\/jpeg;base64,/)
  })

  it('never contacts a local server, by address or by name', async () => {
    // A real listener on this machine, and the real rules that judge an address.
    let contacted = 0
    const server = net.createServer((socket) => {
      contacted++
      socket.destroy()
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    const { port } = server.address() as AddressInfo
    try {
      expect(await fetchAvatarDataUri(`https://127.0.0.1:${port}/x.png`)).toBeUndefined()
      expect(await fetchAvatarDataUri(`https://[::1]:${port}/x.png`)).toBeUndefined()
      answers.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
      expect(await fetchAvatarDataUri(`https://avatars.example.com:${port}/x.png`)).toBeUndefined()
      expect(contacted).toBe(0)

      // The listener does count a connection that reaches it.
      await new Promise<void>((done) => {
        const probe = net.connect(port, '127.0.0.1', () => {
          probe.destroy()
          done()
        })
      })
      expect(contacted).toBe(1)
    } finally {
      server.close()
    }
  })
})
