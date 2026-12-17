import { describe, expect, it } from 'vitest'

import { SseRequestError } from '../errors.js'
import {
  backoffDelay,
  buildStreamUrl,
  isRecord,
  parseEventData,
  RESERVED_QUERY_KEYS,
  resolveStreamTarget,
} from '../utilities.js'

describe('resolveStreamTarget', () => {
  it.each([
    ['', '/sse', '/sse'],
    ['/', '/sse', '/sse'],
    ['///', '/sse', '/sse'],
    ['/sse', '/sse', '/sse'],
    ['/sse/', '/sse', '/sse'],
    ['/api', '/sse', '/api/sse'],
    ['https://api.example.com', '/sse', 'https://api.example.com/sse'],
    ['https://api.example.com/', '/sse', 'https://api.example.com/sse'],
    ['https://api.example.com/sse', '/sse', 'https://api.example.com/sse'],
    ['https://api.example.com/v1', '/sse', 'https://api.example.com/v1/sse'],
    ['https://api.example.com', 'events', 'https://api.example.com/events'],
    ['https://api.example.com', '/api/events/', 'https://api.example.com/api/events'],
    ['https://api.example.com/api/events', '/api/events', 'https://api.example.com/api/events'],
    ['https://api.example.com', '/', 'https://api.example.com/'],
    ['', '/', '/'],
    // A host that is merely NAMED like the path still gets the path.
    ['https://sse', '/sse', 'https://sse/sse'],
    // A path that only ends with the same letters is not the endpoint.
    ['https://api.example.com/my-sse', '/sse', 'https://api.example.com/my-sse/sse'],
    ['wss://api.example.com', '/sse', 'https://api.example.com/sse'],
    ['ws://localhost:4000/', '/sse', 'http://localhost:4000/sse'],
    ['WSS://api.example.com', '/sse', 'https://api.example.com/sse'],
    ['  https://api.example.com  ', '/sse', 'https://api.example.com/sse'],
    ['https://api.example.com#section', '/sse', 'https://api.example.com/sse'],
  ])('endpoint of connect(%j) with path %j is %s', (url, path, endpoint) => {
    expect(resolveStreamTarget(url, path, undefined).endpoint).toBe(endpoint)
  })

  it('returns no params, token or resume position for a bare URL', () => {
    expect(resolveStreamTarget('/', '/sse', undefined)).toEqual({
      endpoint: '/sse',
      params: [],
      lastEventId: undefined,
      token: undefined,
    })
  })

  it('keeps the connect URL query as handshake params, off the endpoint', () => {
    expect(resolveStreamTarget('/sse?tenant=acme&room=a&room=b#x', '/sse', undefined)).toEqual({
      endpoint: '/sse',
      params: [
        ['tenant', 'acme'],
        ['room', 'a'],
        ['room', 'b'],
      ],
      lastEventId: undefined,
      token: undefined,
    })
  })

  it('takes lastEventId out of the params (the bond sends its own)', () => {
    const target = resolveStreamTarget('/?lastEventId=evt-3&tenant=acme', '/sse', undefined)
    expect(target.params).toEqual([['tenant', 'acme']])
    expect(target.lastEventId).toBe('evt-3')
    expect(resolveStreamTarget('/?lastEventId=', '/sse', undefined).lastEventId).toBeUndefined()
  })

  it('serializes auth values and skips null and undefined', () => {
    const target = resolveStreamTarget('/', '/sse', {
      token: 'abc',
      count: 3,
      big: 10n,
      enabled: false,
      scope: { team: 'core' },
      tags: ['a', 'b'],
      missing: undefined,
      empty: null,
    })
    expect(target.params).toEqual([
      ['token', 'abc'],
      ['count', '3'],
      ['big', '10'],
      ['enabled', 'false'],
      ['scope', '{"team":"core"}'],
      ['tags', '["a","b"]'],
    ])
    expect(target.token).toBe('abc')
  })

  it('lets auth replace a same-named param from the URL', () => {
    const target = resolveStreamTarget('/?token=old&tenant=acme', '/sse', { token: 'new' })
    expect(target.params).toEqual([
      ['tenant', 'acme'],
      ['token', 'new'],
    ])
    expect(target.token).toBe('new')
  })

  it('uses the LAST token param, as the server does', () => {
    expect(resolveStreamTarget('/?token=first&token=last', '/sse', undefined).token).toBe('last')
  })

  it('stringifies a non-string token for the POST header', () => {
    expect(resolveStreamTarget('/', '/sse', { token: 12345 }).token).toBe('12345')
  })

  it.each(RESERVED_QUERY_KEYS)('rejects auth.%s, naming why and what to do', (key) => {
    expect(() => resolveStreamTarget('/', '/sse', { [key]: 'x' })).toThrow(
      `@molecule/app-realtime-sse: auth.${key} is not allowed. The server reads the "${key}" query param ` +
        'itself (room joins / resume position) and never passes it to join guards. ' +
        'Join rooms with joinRoom() and rename the auth field.',
    )
  })

  it.each([
    ['a function', () => 'x', 'function'],
    ['a symbol', Symbol('x'), 'symbol'],
  ])('rejects %s as an auth value', (_label, value, type) => {
    expect(() => resolveStreamTarget('/', '/sse', { handler: value })).toThrow(
      new TypeError(
        `@molecule/app-realtime-sse: auth.handler is a ${type}, which cannot be sent as a query param. ` +
          'Pass a string, number, boolean or plain object.',
      ),
    )
  })
})

describe('buildStreamUrl', () => {
  it('returns the bare endpoint when there is nothing to send', () => {
    expect(buildStreamUrl('/sse', [], undefined)).toBe('/sse')
  })

  it('encodes the params and appends the resume position', () => {
    expect(
      buildStreamUrl(
        'https://api.example.com/sse',
        [
          ['token', 'a b&c=d'],
          ['room', 'channel:general'],
          ['room', 'user/42'],
        ],
        'evt 7',
      ),
    ).toBe(
      'https://api.example.com/sse?token=a+b%26c%3Dd&room=channel%3Ageneral&room=user%2F42&lastEventId=evt+7',
    )
  })

  it('round-trips through the URL parser the server uses', () => {
    const url = new URL(
      buildStreamUrl('/sse', [['token', 'a+b c/d?e=f&g#h']], 'id:1'),
      'http://localhost',
    )
    expect(url.pathname).toBe('/sse')
    expect(url.searchParams.get('token')).toBe('a+b c/d?e=f&g#h')
    expect(url.searchParams.get('lastEventId')).toBe('id:1')
  })
})

describe('parseEventData', () => {
  it.each([
    ['{"a":1}', { a: 1 }],
    ['[1,2]', [1, 2]],
    ['"text"', 'text'],
    ['42', 42],
    ['null', null],
    ['true', true],
  ])('parses JSON %s', (raw, expected) => {
    expect(parseEventData(raw)).toEqual(expected)
  })

  it('maps the bare word the server writes for undefined', () => {
    expect(parseEventData('undefined')).toBeUndefined()
  })

  it.each(['plain text', '{broken', ''])('returns non-JSON %j as it is', (raw) => {
    expect(parseEventData(raw)).toBe(raw)
  })
})

describe('backoffDelay', () => {
  it('doubles from the base and jitters between half and all of it', () => {
    expect(backoffDelay(1, 1000, 30_000, 0)).toBe(500)
    expect(backoffDelay(1, 1000, 30_000, 1)).toBe(1000)
    expect(backoffDelay(2, 1000, 30_000, 0)).toBe(1000)
    expect(backoffDelay(3, 1000, 30_000, 0.5)).toBe(3000)
    expect(backoffDelay(4, 1000, 30_000, 1)).toBe(8000)
  })

  it('caps at maxDelay, even for an attempt count that overflows', () => {
    expect(backoffDelay(6, 1000, 30_000, 1)).toBe(30_000)
    expect(backoffDelay(5000, 1000, 30_000, 1)).toBe(30_000)
    expect(backoffDelay(Number.POSITIVE_INFINITY, 1000, 30_000, 0)).toBe(15_000)
  })

  it('treats attempt 0 like the first attempt', () => {
    expect(backoffDelay(0, 1000, 30_000, 1)).toBe(1000)
  })
})

describe('isRecord', () => {
  it('accepts objects and rejects everything else', () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord([])).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord('text')).toBe(false)
    expect(isRecord(undefined)).toBe(false)
  })
})

describe('SseRequestError', () => {
  it('is a named Error subclass with the operation, status, code and body', () => {
    const error = new SseRequestError('leave', 'leaveRoom("a")', '/sse', {
      status: 400,
      rawBody: '{"error":"Invalid leave payload"}',
    })
    expect(error).toBeInstanceOf(Error)
    expect(error).toBeInstanceOf(SseRequestError)
    expect(error.name).toBe('SseRequestError')
    expect(error.operation).toBe('leave')
    expect(error.status).toBe(400)
    expect(error.code).toBe('Invalid leave payload')
    expect(error.body).toEqual({ error: 'Invalid leave payload' })
    expect(error.cause).toBeUndefined()
    expect(error.message).toBe(
      '@molecule/app-realtime-sse: leaveRoom("a") failed: POST /sse responded 400 (Invalid leave payload).',
    )
  })

  it('is not tagged with statusCode or errorKey', () => {
    const error = new SseRequestError('send', 'send("x")', '/sse', { status: 500, rawBody: '' })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })

  it('says so when the response had no body', () => {
    const error = new SseRequestError('send', 'send("x")', '/sse', { status: 500, rawBody: '  ' })
    expect(error.body).toBe('  ')
    expect(error.code).toBeUndefined()
    expect(error.message).toBe(
      '@molecule/app-realtime-sse: send("x") failed: POST /sse responded 500 (no response body).',
    )
    expect(
      new SseRequestError('send', 'send("x")', '/sse', { status: 500, rawBody: '' }).body,
    ).toBeUndefined()
  })

  it('quotes at most 200 characters of a non-JSON body', () => {
    const error = new SseRequestError('send', 'send("x")', '/sse', {
      status: 502,
      rawBody: `<html>${'x'.repeat(500)}</html>`,
    })
    expect(error.message).toBe(
      `@molecule/app-realtime-sse: send("x") failed: POST /sse responded 502 (<html>${'x'.repeat(194)}).`,
    )
  })

  it('ignores a JSON body whose error is not a string', () => {
    const error = new SseRequestError('send', 'send("x")', '/sse', {
      status: 500,
      rawBody: '{"error":{"nested":true}}',
    })
    expect(error.code).toBeUndefined()
    expect(error.body).toEqual({ error: { nested: true } })
  })

  it('gives the 403 next step only for sends', () => {
    const body = { status: 403, rawBody: '{"error":"Forbidden"}' }
    expect(new SseRequestError('send', 'sendTo("a", "x")', '/sse', body).message).toContain(
      'sendTo() only reaches a room after joinRoom() for it has resolved.',
    )
    expect(new SseRequestError('join', 'joinRoom("a")', '/sse', body).message).toBe(
      '@molecule/app-realtime-sse: joinRoom("a") failed: POST /sse responded 403 (Forbidden).',
    )
  })

  it('keeps what fetch threw as the cause, whatever it was', () => {
    const cause = new TypeError('Failed to fetch')
    const error = new SseRequestError('send', 'send("x")', '/sse', { cause })
    expect(error.cause).toBe(cause)
    expect(error.status).toBeUndefined()
    expect(error.message).toBe(
      '@molecule/app-realtime-sse: send("x") failed: POST /sse did not complete (Failed to fetch).',
    )
    expect(new SseRequestError('send', 'send("x")', '/sse', { cause: 'offline' }).message).toBe(
      '@molecule/app-realtime-sse: send("x") failed: POST /sse did not complete (offline).',
    )
  })

  it('names the timeout when the bond aborted the request', () => {
    const error = new SseRequestError('join', 'joinRoom("a")', '/sse', {
      cause: new DOMException('aborted', 'AbortError'),
      timedOutAfter: 10_000,
    })
    expect(error.message).toBe(
      '@molecule/app-realtime-sse: joinRoom("a") failed: POST /sse timed out after 10000 ms.',
    )
  })
})
