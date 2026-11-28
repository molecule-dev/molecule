/**
 * Tests for the Express body parser provider, focusing on the audit-hardened
 * request size limits added to `express.json()` and `busboy`.
 */

import type { EventEmitter } from 'node:events'

import type { BusboyConfig } from 'busboy'
import type express from 'express'

import type { JsonParserOptions } from '@molecule/api-middleware-body-parser'

const { mockJsonFactory, mockBusboy, captured } = await vi.hoisted(async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')
  /**
   * Mutable container so factory-captured options survive across the module
   * boundary (vi.hoisted returns by value for primitives).
   */
  const captured: {
    jsonOptions: JsonParserOptions | undefined
    busboyOptions: BusboyConfig | undefined
  } = { jsonOptions: undefined, busboyOptions: undefined }

  const mockJsonMiddleware = vi.fn(
    (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
  )
  const mockJsonFactory = vi.fn((options?: JsonParserOptions) => {
    captured.jsonOptions = options
    return mockJsonMiddleware
  })

  /**
   * busboy(config) returns a parser stream. The stand-in is an EventEmitter that also accepts the
   * write/end calls `req.pipe()` makes on its destination and emits `finish`, so the full
   * urlEncodedParser flow completes.
   */
  const mockBusboy = vi.fn((config: BusboyConfig) => {
    captured.busboyOptions = config
    return Object.assign(new NodeEventEmitter(), { write: () => true, end: () => undefined })
  })

  return { mockJsonFactory, mockBusboy, captured }
})

vi.mock('express', () => ({
  default: {
    json: mockJsonFactory,
  },
}))

vi.mock('busboy', () => ({
  default: mockBusboy,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: (key: string, _values: unknown, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { jsonParserFactory, provider } from '../provider.js'

interface MockRequest {
  headers: Record<string, string> | null
  body?: unknown
  on?: () => undefined
  pipe?: <T extends EventEmitter>(dest: T) => T
}

const mockRes = {} as express.Response

/**
 * A URL-encoded request whose pipe ends at once, as an empty body does.
 *
 * @param contentType - Its Content-Type.
 * @returns The request stand-in.
 */
const formRequest = (contentType: string): MockRequest => ({
  headers: { 'content-type': contentType },
  on: () => undefined,
  pipe: <T extends EventEmitter>(dest: T): T => {
    process.nextTick(() => dest.emit('finish'))
    return dest
  },
})

describe('@molecule/api-middleware-body-parser-express', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('provider', () => {
    it('should be a middleware function', () => {
      expect(typeof provider).toBe('function')
    })

    it('should call next() for requests without multipart content-type', () => {
      const next = vi.fn()
      const req: MockRequest = { headers: { 'content-type': 'application/json' } }
      provider(req, mockRes, next)
      expect(next).toHaveBeenCalled()
    })

    it('should set req.body and call next for requests with null headers', () => {
      const next = vi.fn()
      const req: MockRequest = { headers: null }
      provider(req, mockRes, next)
      expect(req.body).toEqual({})
      expect(next).toHaveBeenCalled()
    })

    it("leaves a multipart body unread for the route's upload parser", () => {
      const next = vi.fn()
      const req: MockRequest = { headers: { 'content-type': 'multipart/form-data; boundary=x' } }
      provider(req, mockRes, next)
      expect(next).toHaveBeenCalledWith()
      expect(req.body).toEqual({})
      expect(mockBusboy).not.toHaveBeenCalled()
    })

    it.each([
      'application/x-www-form-urlencoded',
      'application/x-www-form-urlencoded;charset=UTF-8',
    ])('should route %s to busboy parser', async (contentType) => {
      const next = vi.fn()
      const req = formRequest(contentType)
      provider(req, mockRes, next)
      await vi.waitFor(() => expect(next).toHaveBeenCalled())
      expect(mockBusboy).toHaveBeenCalledWith(expect.objectContaining({ headers: req.headers }))
    })

    it('sets req.body to {} when the JSON parser read nothing', () => {
      const next = vi.fn()
      const req: MockRequest = { headers: { 'content-type': 'text/plain' } }
      provider(req, mockRes, next)
      expect(req.body).toEqual({})
      expect(next).toHaveBeenCalledWith(undefined)
    })
  })

  describe('JSON parser audit limits', () => {
    it('should set a 2MB limit on express.json()', () => {
      expect(captured.jsonOptions).toBeDefined()
      expect(captured.jsonOptions?.limit).toBe('2mb')
    })

    it('should include a verify function for rawBody support', () => {
      expect(captured.jsonOptions).toBeDefined()
      expect(typeof captured.jsonOptions?.verify).toBe('function')
    })
  })

  describe('Busboy audit limits', () => {
    beforeEach(async () => {
      const next = vi.fn()
      provider(formRequest('application/x-www-form-urlencoded'), mockRes, next)
      await vi.waitFor(() => expect(next).toHaveBeenCalled())
    })

    it('should pass busboy one field past the limit of 100, where the parser counts it', () => {
      // busboy drops every field past its limit without a word, so 101 is passed: the parser sees
      // the 101st field and refuses the body (413) instead of passing on the first 100.
      expect(captured.busboyOptions).toBeDefined()
      expect(captured.busboyOptions?.limits?.fields).toBe(101)
    })

    it('should set a files limit of 0 (no file uploads through body parser)', () => {
      expect(captured.busboyOptions).toBeDefined()
      expect(captured.busboyOptions?.limits?.files).toBe(0)
    })

    it('should set a fieldSize limit of 1MB (1024 * 1024)', () => {
      expect(captured.busboyOptions).toBeDefined()
      expect(captured.busboyOptions?.limits?.fieldSize).toBe(1024 * 1024)
    })

    it('should set a fileSize limit of 1024 bytes', () => {
      expect(captured.busboyOptions).toBeDefined()
      expect(captured.busboyOptions?.limits?.fileSize).toBe(1024)
    })

    it('should set a parts limit of 110', () => {
      expect(captured.busboyOptions).toBeDefined()
      expect(captured.busboyOptions?.limits?.parts).toBe(110)
    })
  })

  describe('jsonParserFactory', () => {
    it('should create a middleware function', () => {
      const middleware = jsonParserFactory({ limit: '5mb' })
      expect(typeof middleware).toBe('function')
    })

    it('should pass options to express.json()', () => {
      jsonParserFactory({ limit: '10mb', strict: true })
      // mockJsonFactory is called once at module level (for the default parser)
      // and once for each jsonParserFactory call
      const lastCall = mockJsonFactory.mock.calls[mockJsonFactory.mock.calls.length - 1]
      expect(lastCall[0]).toEqual({ limit: '10mb', strict: true })
    })

    it('should call next when the created middleware is invoked', () => {
      const middleware = jsonParserFactory()
      const next = vi.fn()
      middleware({}, mockRes, next)
      expect(next).toHaveBeenCalled()
    })
  })
})
