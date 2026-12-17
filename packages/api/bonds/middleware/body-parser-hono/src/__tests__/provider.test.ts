import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Middleware } from '@molecule/api-middleware-body-parser'

import { jsonParserFactory, provider } from '../index.js'

const KILOBYTE = 1024
const MEGABYTE = 1024 * 1024
const JSON_HEADERS = { 'content-type': 'application/json' }
const FORM_HEADERS = { 'content-type': 'application/x-www-form-urlencoded' }
const TOO_LARGE = {
  error: 'The request is too large.',
  errorKey: 'middleware.error.payloadTooLarge',
}
const BAD_REQUEST = { error: 'Bad request.', errorKey: 'middleware.error.badRequest' }

const encoder = new TextEncoder()

// Built from code points so this file stays ASCII: two, three and four UTF-8 bytes each.
const E_ACUTE = String.fromCodePoint(0xe9)
const SNOWMAN = String.fromCodePoint(0x2603)
const GRIN = String.fromCodePoint(0x1f600)

interface TestRequest {
  fetchRequest: Request
  body?: unknown
  rawBody?: string
}

interface TestResponse {
  statusCode: number | undefined
  payload: unknown
  status(code: number): TestResponse
  send(body: unknown): void
}

interface TaggedError extends Error {
  statusCode?: number
  errorKey?: string
}

function createResponse(): TestResponse {
  const response: TestResponse = {
    statusCode: undefined,
    payload: undefined,
    status(code) {
      response.statusCode = code
      return response
    },
    send(body) {
      response.payload = body
    },
  }
  return response
}

/** Builds a Fetch request whose body, when present, is a string or bytes. */
function post(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request('https://api.example.test/echo', { method: 'POST', headers, body })
}

/** Builds a chunked request, which carries no Content-Length header. */
function streamed(
  chunks: Uint8Array[],
  headers: Record<string, string>,
  hooks: { onPull?: () => void; onCancel?: () => void; failAfter?: number } = {},
): Request {
  let index = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      hooks.onPull?.()
      if (hooks.failAfter !== undefined && index >= hooks.failAfter) {
        controller.error(new Error('socket hang up'))
      } else if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      } else {
        controller.close()
      }
    },
    cancel() {
      hooks.onCancel?.()
    },
  })
  const init: RequestInit & { duplex: 'half' } = { method: 'POST', headers, body, duplex: 'half' }
  return new Request('https://api.example.test/echo', init)
}

async function run(
  middleware: Middleware,
  fetchRequest: Request,
  initial: { body?: unknown } = {},
) {
  const request: TestRequest = { fetchRequest, ...initial }
  const response = createResponse()
  const next = vi.fn<(error?: unknown) => void>()
  await Promise.resolve(middleware(request, response, next))
  return { request, response, next }
}

/** Asserts the parser continued without an error and without writing a response. */
function expectContinued(result: Awaited<ReturnType<typeof run>>): void {
  expect(result.next).toHaveBeenCalledTimes(1)
  expect(result.next).toHaveBeenCalledWith()
  expect(result.response.statusCode).toBeUndefined()
  expect(result.response.payload).toBeUndefined()
}

/** Asserts the parser forwarded one tagged client error and wrote no response itself. */
function expectForwarded(
  result: Awaited<ReturnType<typeof run>>,
  expected: { statusCode: number; errorKey: string; message?: string },
): TaggedError {
  expect(result.next).toHaveBeenCalledTimes(1)
  const error: unknown = result.next.mock.calls[0][0]
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject(expected)
  expect(result.response.statusCode).toBeUndefined()
  expect(result.response.payload).toBeUndefined()
  expect(result.request.body).toBeUndefined()
  return error as TaggedError
}

/** Asserts the form parser answered the request itself and did not continue. */
function expectAnswered(
  result: Awaited<ReturnType<typeof run>>,
  statusCode: number,
  payload: { error: string; errorKey: string },
): void {
  expect(result.next).not.toHaveBeenCalled()
  expect(result.response.statusCode).toBe(statusCode)
  expect(result.response.payload).toEqual(payload)
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('@molecule/api-middleware-body-parser-hono provider: JSON', () => {
  it('parses a JSON object, keeps the raw text, and continues exactly once', async () => {
    const payload = '{"name":"Ada","count":3,"nested":{"ok":true}}'
    const result = await run(provider, post(payload, JSON_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual({ name: 'Ada', count: 3, nested: { ok: true } })
    expect(result.request.rawBody).toBe(payload)
  })

  it('parses a JSON array', async () => {
    const result = await run(provider, post('[1,"two",{"three":3}]', JSON_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual([1, 'two', { three: 3 }])
  })

  it('matches the media type case-insensitively and ignores its parameters', async () => {
    const result = await run(
      provider,
      post('{"ok":true}', { 'content-type': '  Application/JSON ; charset=utf-8' }),
    )

    expectContinued(result)
    expect(result.request.body).toEqual({ ok: true })
  })

  it('preserves the raw body byte-for-byte for signature checks', async () => {
    const note = `caf${E_ACUTE} ${SNOWMAN}`
    const payload = ` {\n  "amount": 1.50,\t"note": "${note}"\r\n}\n`
    const result = await run(provider, post(payload, JSON_HEADERS))

    expectContinued(result)
    expect(result.request.rawBody).toBe(payload)
    expect(result.request.body).toEqual({ amount: 1.5, note })
  })

  it('treats an empty JSON body as an empty object without a raw body', async () => {
    const result = await run(provider, post('', JSON_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual({})
    expect(result.request.rawBody).toBeUndefined()
  })

  it('treats a request without a body stream as an empty object', async () => {
    const request = new Request('https://api.example.test/echo', { headers: JSON_HEADERS })
    expect(request.body).toBeNull()

    const result = await run(provider, request)

    expectContinued(result)
    expect(result.request.body).toEqual({})
    expect(result.request.rawBody).toBeUndefined()
  })

  it('forwards malformed JSON as a tagged 400 without leaking the request text', async () => {
    const result = await run(provider, post('{"password":"hunter2",', JSON_HEADERS))

    const error = expectForwarded(result, {
      statusCode: 400,
      errorKey: 'middleware.error.badRequest',
      message: 'Bad request.',
    })
    expect(JSON.stringify({ message: error.message, cause: error.cause })).not.toContain('hunter2')
  })

  it.each([
    ['a string', '"hello"'],
    ['a number', '42'],
    ['null', 'null'],
    ['a boolean', 'true'],
  ])('rejects %s as a JSON document in strict mode', async (_label, payload) => {
    const result = await run(provider, post(payload, JSON_HEADERS))

    expectForwarded(result, { statusCode: 400, errorKey: 'middleware.error.badRequest' })
  })

  it('accepts JSON whitespace before the document in strict mode', async () => {
    const result = await run(provider, post(' \t\r\n[1]', JSON_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual([1])
  })

  it('leaves a body an earlier parser already set, without reading the stream', async () => {
    const request = post('{"ignored":true}', JSON_HEADERS)
    const existing = { from: 'webhook' }

    const result = await run(provider, request, { body: existing })

    expectContinued(result)
    expect(result.request.body).toBe(existing)
    expect(result.request.rawBody).toBeUndefined()
    expect(request.bodyUsed).toBe(false)
  })

  it.each([
    ['multipart uploads', 'multipart/form-data; boundary=x'],
    ['plain text', 'text/plain'],
    ['binary data', 'application/octet-stream'],
    ['a JSON suffix type it was not configured for', 'application/vnd.api+json'],
  ])('leaves %s unread for the route and sets an empty body', async (_label, contentType) => {
    const request = post('--x\r\nraw bytes', { 'content-type': contentType })

    const result = await run(provider, request)

    expectContinued(result)
    expect(result.request.body).toEqual({})
    expect(result.request.rawBody).toBeUndefined()
    expect(request.bodyUsed).toBe(false)
    await expect(request.text()).resolves.toBe('--x\r\nraw bytes')
  })

  it('sets an empty body when the content type is missing', async () => {
    const request = new Request('https://api.example.test/echo', {
      method: 'POST',
      body: encoder.encode('{"a":1}'),
    })
    expect(request.headers.get('content-type')).toBeNull()

    const result = await run(provider, request)

    expectContinued(result)
    expect(result.request.body).toEqual({})
    expect(request.bodyUsed).toBe(false)
  })
})

describe('@molecule/api-middleware-body-parser-hono provider: size limits', () => {
  it('rejects a declared Content-Length over 2mb before reading any of the body', async () => {
    const pulls = vi.fn()
    const request = streamed(
      [encoder.encode('{"a":1}')],
      { ...JSON_HEADERS, 'content-length': String(2 * MEGABYTE + 1) },
      { onPull: pulls },
    )

    const result = await run(provider, request)

    expectForwarded(result, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
    expect(request.bodyUsed).toBe(false)
  })

  it('accepts a JSON body of exactly 2mb and rejects one byte more', async () => {
    const wrapper = '{"a":""}'.length
    const exact = `{"a":"${'x'.repeat(2 * MEGABYTE - wrapper)}"}`
    const over = `{"a":"${'x'.repeat(2 * MEGABYTE - wrapper + 1)}"}`
    expect(encoder.encode(exact).byteLength).toBe(2 * MEGABYTE)

    const accepted = await run(provider, post(exact, JSON_HEADERS))
    expectContinued(accepted)
    expect(accepted.request.rawBody).toHaveLength(2 * MEGABYTE)

    const rejected = await run(provider, post(over, JSON_HEADERS))
    expectForwarded(rejected, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
  })

  it('enforces the limit on a chunked body that declares no length, and stops reading', async () => {
    const chunk = encoder.encode('x'.repeat(KILOBYTE))
    const pulls = vi.fn()
    const cancelled = vi.fn()
    const request = streamed(
      Array.from({ length: 64 }, () => chunk),
      JSON_HEADERS,
      {
        onPull: pulls,
        onCancel: cancelled,
      },
    )
    expect(request.headers.get('content-length')).toBeNull()

    const result = await run(jsonParserFactory({ limit: '4kb' }), request)

    expectForwarded(result, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
    expect(cancelled).toHaveBeenCalledTimes(1)
    // Five 1kb chunks cross the 4kb limit. The rest of the 64kb body is never requested.
    expect(pulls.mock.calls.length).toBeLessThan(10)
  })

  it('counts streamed bytes even when Content-Length understates the body', async () => {
    const request = streamed(
      [encoder.encode('{"a":"'), encoder.encode('x'.repeat(64)), encoder.encode('"}')],
      { ...JSON_HEADERS, 'content-length': '8' },
    )

    const result = await run(jsonParserFactory({ limit: 32 }), request)

    expectForwarded(result, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
  })

  it('falls back to counting bytes when Content-Length is not a number', async () => {
    const request = streamed([encoder.encode('{"a":1}')], {
      ...JSON_HEADERS,
      'content-length': 'not-a-number',
    })

    const result = await run(jsonParserFactory({ limit: 32 }), request)

    expectContinued(result)
    expect(result.request.body).toEqual({ a: 1 })
  })

  it('measures the limit in bytes, not characters', async () => {
    // Ten two-byte characters: 10 characters but 20 bytes, plus the 8-byte wrapper.
    const payload = `{"a":"${E_ACUTE.repeat(10)}"}`
    expect(payload).toHaveLength(18)
    expect(encoder.encode(payload).byteLength).toBe(28)

    const rejected = await run(jsonParserFactory({ limit: 27 }), post(payload, JSON_HEADERS))
    expectForwarded(rejected, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })

    const accepted = await run(jsonParserFactory({ limit: 28 }), post(payload, JSON_HEADERS))
    expectContinued(accepted)
    expect(accepted.request.body).toEqual({ a: E_ACUTE.repeat(10) })
  })

  it('decodes a character split across two chunks', async () => {
    const payload = `{"face":"${GRIN}","accent":"${E_ACUTE}"}`
    const bytes = encoder.encode(payload)
    const emojiStart = bytes.indexOf(0xf0)
    const request = streamed(
      [bytes.slice(0, emojiStart + 2), bytes.slice(emojiStart + 2, -3), bytes.slice(-3)],
      JSON_HEADERS,
    )

    const result = await run(provider, request)

    expectContinued(result)
    expect(result.request.body).toEqual({ face: GRIN, accent: E_ACUTE })
    expect(result.request.rawBody).toBe(payload)
  })

  it('forwards a tagged 400 when the body stream fails mid-request', async () => {
    const request = streamed([encoder.encode('{"a":')], JSON_HEADERS, { failAfter: 1 })

    const result = await run(provider, request)

    const error = expectForwarded(result, {
      statusCode: 400,
      errorKey: 'middleware.error.badRequest',
      message: 'Bad request.',
    })
    expect(error.message).not.toContain('socket hang up')
  })

  it('releases the stream lock after reading or rejecting a body', async () => {
    const parsed = post('{"a":1}', JSON_HEADERS)
    await run(provider, parsed)
    expect(parsed.body?.locked).toBe(false)

    const rejected = streamed([encoder.encode('x'.repeat(64))], JSON_HEADERS)
    await run(jsonParserFactory({ limit: 8 }), rejected)
    expect(rejected.body?.locked).toBe(false)
  })
})

describe('@molecule/api-middleware-body-parser-hono provider: URL-encoded forms', () => {
  it('decodes fields, parsing JSON-looking values and keeping plain strings', async () => {
    const result = await run(
      provider,
      post(
        'name=Ada+Lovelace&email=ada%40example.test&age=36&admin=true&tags=%5B%22a%22%2C%22b%22%5D&note=',
        { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      ),
    )

    expectContinued(result)
    expect(result.request.body).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.test',
      age: 36,
      admin: true,
      tags: ['a', 'b'],
      note: '',
    })
  })

  it('never records a raw body for a form', async () => {
    const result = await run(provider, post('a=1', FORM_HEADERS))

    expectContinued(result)
    expect(result.request.rawBody).toBeUndefined()
  })

  it('keeps the last value of a repeated field', async () => {
    const result = await run(provider, post('color=red&color=blue', FORM_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual({ color: 'blue' })
  })

  it('collects fields on a prototype-free object, so __proto__ is only data', async () => {
    const result = await run(
      provider,
      post('__proto__=%7B%22polluted%22%3Atrue%7D&constructor=x', FORM_HEADERS),
    )

    expectContinued(result)
    const body = result.request.body as Record<string, unknown>
    expect(Object.getPrototypeOf(body)).toBeNull()
    expect(Object.keys(body).sort()).toEqual(['__proto__', 'constructor'])
    expect(body.constructor).toBe('x')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('returns an empty object for an empty form', async () => {
    const result = await run(provider, post('', FORM_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual({})
    expect(Object.getPrototypeOf(result.request.body)).toBeNull()
  })

  it('accepts 100 fields and answers 413 itself for the 101st', async () => {
    const fields = (count: number) =>
      Array.from({ length: count }, (_value, index) => `f${index}=${index}`).join('&')

    const accepted = await run(provider, post(fields(100), FORM_HEADERS))
    expectContinued(accepted)
    expect(Object.keys(accepted.request.body as object)).toHaveLength(100)

    const rejected = await run(provider, post(fields(101), FORM_HEADERS))
    expectAnswered(rejected, 413, TOO_LARGE)
  })

  it('answers 413 for a single field value over 1mb', async () => {
    const atLimit = await run(provider, post(`blob=${'a'.repeat(MEGABYTE)}`, FORM_HEADERS))
    expectContinued(atLimit)

    const overLimit = await run(provider, post(`blob=${'a'.repeat(MEGABYTE + 1)}`, FORM_HEADERS))
    expectAnswered(overLimit, 413, TOO_LARGE)
  })

  it('answers 413 for a form body over 2mb, declared or streamed', async () => {
    const declared = await run(
      provider,
      post('a=1', { ...FORM_HEADERS, 'content-length': String(2 * MEGABYTE + 1) }),
    )
    expectAnswered(declared, 413, TOO_LARGE)

    const half = encoder.encode(`f=${'a'.repeat(MEGABYTE - 2)}&`)
    const chunked = await run(provider, streamed([half, half, encoder.encode('z=1')], FORM_HEADERS))
    expectAnswered(chunked, 413, TOO_LARGE)
  })

  it('answers 400 itself when the form stream fails mid-request', async () => {
    const request = streamed([encoder.encode('a=1&b=')], FORM_HEADERS, { failAfter: 1 })

    const result = await run(provider, request)

    expectAnswered(result, 400, BAD_REQUEST)
  })
})

describe('@molecule/api-middleware-body-parser-hono jsonParserFactory', () => {
  it('defaults to a 100kb limit', async () => {
    const wrapper = '{"a":""}'.length
    const parser = jsonParserFactory()

    const accepted = await run(
      parser,
      post(`{"a":"${'x'.repeat(100 * KILOBYTE - wrapper)}"}`, JSON_HEADERS),
    )
    expectContinued(accepted)

    const rejected = await run(
      parser,
      post(`{"a":"${'x'.repeat(100 * KILOBYTE - wrapper + 1)}"}`, JSON_HEADERS),
    )
    expectForwarded(rejected, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
  })

  it.each([
    ['a number of bytes', 16, 16],
    ['a bare numeric string', '16', 16],
    ['bytes', '16b', 16],
    ['kilobytes', '1kb', KILOBYTE],
    ['fractional kilobytes, rounded down', '1.5kb', 1536],
    ['upper-case units after a space', '1 KB', KILOBYTE],
    ['megabytes', '1mb', MEGABYTE],
  ])('reads a limit given as %s', async (_label, limit, bytes) => {
    const parser = jsonParserFactory({ limit })
    const wrapper = '{"a":""}'.length

    const accepted = await run(parser, post(`{"a":"${'x'.repeat(bytes - wrapper)}"}`, JSON_HEADERS))
    expectContinued(accepted)

    const rejected = await run(
      parser,
      post(`{"a":"${'x'.repeat(bytes - wrapper + 1)}"}`, JSON_HEADERS),
    )
    expectForwarded(rejected, {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
  })

  it.each([
    ['zero', 0],
    ['a zero string', '0'],
    ['a negative number', -1],
    ['a fraction of a byte', '0.5b'],
    ['an unknown unit', '10tb'],
    ['a malformed number', '1..2'],
    ['words', 'plenty'],
    ['an empty string', ''],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['more bytes than a safe integer', '9007199254740993gb'],
  ])('refuses %s as a limit when the parser is created', (_label, limit) => {
    expect(() => jsonParserFactory({ limit })).toThrow(
      new RangeError('Invalid request body limit.'),
    )
  })

  it('accepts any JSON value when strict mode is off', async () => {
    const parser = jsonParserFactory({ strict: false })

    const text = await run(parser, post('"hello"', JSON_HEADERS))
    expectContinued(text)
    expect(text.request.body).toBe('hello')

    const number = await run(parser, post('42', JSON_HEADERS))
    expectContinued(number)
    expect(number.request.body).toBe(42)

    const malformed = await run(parser, post('{nope', JSON_HEADERS))
    expectForwarded(malformed, {
      statusCode: 400,
      errorKey: 'middleware.error.badRequest',
      message: 'Bad request.',
    })
  })

  it('does not record a raw body', async () => {
    const result = await run(jsonParserFactory(), post('{"a":1}', JSON_HEADERS))

    expectContinued(result)
    expect(result.request.body).toEqual({ a: 1 })
    expect(result.request.rawBody).toBeUndefined()
  })

  it('leaves URL-encoded forms to the global parser', async () => {
    const request = post('a=1', FORM_HEADERS)

    const result = await run(jsonParserFactory(), request)

    expectContinued(result)
    expect(result.request.body).toEqual({})
    expect(request.bodyUsed).toBe(false)
  })

  it.each([
    ['an exact custom type', 'application/vnd.api+json', 'application/vnd.api+json', true],
    [
      'a custom type in any letter case',
      'Application/Vnd.API+JSON',
      'application/vnd.api+json',
      true,
    ],
    ['a +json suffix wildcard', 'application/*+json', 'application/vnd.api+json', true],
    ['a subtype wildcard', 'application/*', 'application/csp-report', true],
    ['a full wildcard', '*/*', 'text/plain', true],
    ['a type wildcard', '*/json', 'text/json', true],
    [
      'a suffix wildcard against a type without the suffix',
      'application/*+json',
      'application/json',
      false,
    ],
    ['a subtype wildcard against another type', 'application/*', 'text/plain', false],
    [
      'a custom type against the default JSON type',
      'application/vnd.api+json',
      'application/json',
      false,
    ],
    ['a shorthand without a slash', 'json', 'application/json', false],
  ])('configured with %s', async (_label, offered, actual, parses) => {
    const request = post('{"a":1}', { 'content-type': actual })

    const result = await run(jsonParserFactory({ type: offered }), request)

    expectContinued(result)
    expect(result.request.body).toEqual(parses ? { a: 1 } : {})
    expect(request.bodyUsed).toBe(parses)
  })

  it('accepts any of several configured types', async () => {
    const parser = jsonParserFactory({ type: ['application/json', 'application/csp-report'] })

    const report = await run(parser, post('{"a":1}', { 'content-type': 'application/csp-report' }))
    expect(report.request.body).toEqual({ a: 1 })

    const json = await run(parser, post('{"b":2}', JSON_HEADERS))
    expect(json.request.body).toEqual({ b: 2 })

    const other = await run(parser, post('{"c":3}', { 'content-type': 'text/plain' }))
    expect(other.request.body).toEqual({})
  })

  it('creates independent parsers, each with its own limit', async () => {
    const small = jsonParserFactory({ limit: 8 })
    const large = jsonParserFactory({ limit: 64 })
    const payload = '{"a":"0123456789"}'

    expectForwarded(await run(small, post(payload, JSON_HEADERS)), {
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
      message: 'The request is too large.',
    })
    expectContinued(await run(large, post(payload, JSON_HEADERS)))
  })
})
