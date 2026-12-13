import { Readable } from 'node:stream'

import { describe, expect, it, vi } from 'vitest'

import type { Middleware } from '../parser.js'
import {
  createUploadParser,
  describeUploadField,
  getParsedUploads,
  matchesUploadField,
  normalizeUrlencodedBody,
  parseUrlencodedStream,
  setParsedUploads,
  setUploadParserFactory,
  type UploadParserFactory,
} from '../upload-parser.js'

const storage = (): never => {
  throw new Error('not used')
}

describe('createUploadParser', () => {
  it('passes an error to next when no factory is bonded, instead of hanging', async () => {
    vi.resetModules()
    const fresh = await import('../upload-parser.js')
    const next = vi.fn()
    fresh.createUploadParser({ field: 'f', maxFileBytes: 1, storage })({}, {}, next)
    expect(next.mock.calls[0][0]).toBeInstanceOf(Error)
    expect(String(next.mock.calls[0][0])).toContain('setUploadParserFactory')
  })

  it('looks the factory up on the first request, so a router can be built before wiring', () => {
    const parser = createUploadParser({ field: 'photo', maxFileBytes: 10, storage })
    const inner: Middleware = vi.fn((_req, _res, next) => next())
    const factory = vi.fn(() => inner) as unknown as UploadParserFactory
    setUploadParserFactory(factory)
    const next = vi.fn()
    parser({}, {}, next)
    parser({}, {}, next)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(vi.mocked(factory).mock.calls[0][0]).toMatchObject({ field: 'photo', maxFileBytes: 10 })
    expect(inner).toHaveBeenCalledTimes(2)
    expect(next).toHaveBeenCalledTimes(2)
  })
})

describe('parsed uploads', () => {
  it('are kept per field on the request', () => {
    const req = {}
    setParsedUploads(req, 'a', [{ id: '1' }])
    setParsedUploads(req, 'b', [{ id: '2' }, { id: '3' }])
    expect(getParsedUploads(req, 'b').map((f) => f.id)).toEqual(['2', '3'])
    expect(getParsedUploads(req).map((f) => f.id)).toEqual(['1', '2', '3'])
    expect(getParsedUploads(req, 'c')).toEqual([])
    expect(getParsedUploads(null)).toEqual([])
  })
})

describe('upload field matchers and urlencoded helpers', () => {
  it('matches string, array, RegExp, and predicate field matchers', () => {
    expect(matchesUploadField('avatar', 'avatar')).toBe(true)
    expect(matchesUploadField('avatar', 'other')).toBe(false)
    expect(matchesUploadField(['a', 'b'], 'b')).toBe(true)
    expect(matchesUploadField(['a', 'b'], 'c')).toBe(false)
    expect(matchesUploadField(/^attachment-\d+$/, 'attachment-1')).toBe(true)
    expect(matchesUploadField(/^attachment-\d+$/, 'attachment-x')).toBe(false)
    expect(matchesUploadField((name) => name.startsWith('doc_'), 'doc_1')).toBe(true)
    expect(matchesUploadField((name) => name.startsWith('doc_'), 'img_1')).toBe(false)
    expect(describeUploadField('avatar')).toBe('avatar')
    expect(describeUploadField(['a', 'b'])).toBe('a, b')
    expect(describeUploadField(/^attachment-\d+$/)).toBe('/^attachment-\\d+$/')
    expect(describeUploadField(() => true)).toBe('file')
  })

  it('parses urlencoded streams and enforces maxFields and maxFieldBytes', async () => {
    const ok = await parseUrlencodedStream(Readable.from(['from=alice&subject=hello+world']), {
      maxFields: 5,
      maxFieldBytes: 64,
    })
    expect(ok).toEqual({ from: 'alice', subject: 'hello world' })

    const tooMany = await parseUrlencodedStream(Readable.from(['a=1&b=2&c=3']), {
      maxFields: 2,
      maxFieldBytes: 64,
    })
    expect(tooMany).toBe('tooLarge')

    const tooBig = await parseUrlencodedStream(Readable.from([`a=${'x'.repeat(100)}`]), {
      maxFields: 5,
      maxFieldBytes: 32,
    })
    expect(tooBig).toBe('tooLarge')

    expect(
      normalizeUrlencodedBody({ a: '1', b: ['2', '3'], c: 4 }, { maxFields: 5, maxFieldBytes: 16 }),
    ).toEqual({ a: '1', b: '2', c: '4' })
    expect(normalizeUrlencodedBody({ a: '1', b: '2' }, { maxFields: 1, maxFieldBytes: 16 })).toBe(
      'tooLarge',
    )
  })
})
