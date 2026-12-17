import { afterEach, describe, expect, it, vi } from 'vitest'

import { createEventId, exceptionsFromThrown, MAX_CAUSES, splitErrorMessage } from '../exception.js'

const handled = { type: 'generic', handled: true }

describe('exceptionsFromThrown', () => {
  it('converts an Error with its type, message, frames and mechanism', () => {
    const [entry] = exceptionsFromThrown(new TypeError('bad id'), handled)
    expect(entry.type).toBe('TypeError')
    expect(entry.value).toBe('bad id')
    expect(entry.mechanism).toEqual(handled)
    expect(entry.stacktrace?.frames.length).toBeGreaterThan(0)
  })

  it('uses a custom error class name when `name` is not overridden', () => {
    class PaymentError extends Error {}
    const [entry] = exceptionsFromThrown(new PaymentError('declined'), handled)
    // Error subclasses inherit name "Error" from the prototype unless set.
    expect(entry.type).toBe('Error')
    const named = Object.assign(new PaymentError('declined'), { name: 'PaymentError' })
    expect(exceptionsFromThrown(named, handled)[0].type).toBe('PaymentError')
  })

  it('orders a cause chain oldest first with the captured error last', () => {
    const root = new Error('socket closed')
    const middle = new Error('query failed', { cause: root })
    const top = new Error('load orders failed', { cause: middle })

    const values = exceptionsFromThrown(top, handled)
    expect(values.map((entry) => entry.value)).toEqual([
      'socket closed',
      'query failed',
      'load orders failed',
    ])
    expect(values[2].mechanism).toEqual(handled)
    expect(values[0].mechanism).toBeUndefined()
  })

  it('stops at cyclic causes and caps the chain', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    Object.assign(a, { cause: b })
    expect(exceptionsFromThrown(b, handled).map((entry) => entry.value)).toEqual(['a', 'b'])

    let deep: Error = new Error('cause-0')
    for (let index = 1; index <= 20; index++) deep = new Error(`cause-${index}`, { cause: deep })
    expect(exceptionsFromThrown(deep, handled)).toHaveLength(MAX_CAUSES + 1)
  })

  it('reports a non-Error cause as its own entry', () => {
    const values = exceptionsFromThrown(new Error('outer', { cause: 'timeout' }), handled)
    expect(values[0]).toEqual({ type: 'Error', value: 'timeout' })
  })

  it('converts thrown strings, objects and primitives', () => {
    expect(exceptionsFromThrown('plain failure', handled)).toEqual([
      { type: 'Error', value: 'plain failure', mechanism: handled },
    ])
    expect(exceptionsFromThrown({ status: 500, body: 'x' }, handled)[0].value).toBe(
      'Non-Error exception captured with keys: body, status',
    )
    expect(exceptionsFromThrown(42, handled)[0].value).toBe(
      'Non-Error exception captured with value: 42',
    )
    expect(exceptionsFromThrown(undefined, handled)[0].value).toBe(
      'Non-Error exception captured with value: undefined',
    )
  })

  it('uses rejection wording and type for promise rejections', () => {
    const [entry] = exceptionsFromThrown(
      null,
      { type: 'onunhandledrejection', handled: false },
      'promise rejection',
    )
    expect(entry).toEqual({
      type: 'UnhandledRejection',
      value: 'Non-Error promise rejection captured with value: null',
      mechanism: { type: 'onunhandledrejection', handled: false },
    })
  })

  it('accepts error-like plain objects (cross-realm or serialized errors)', () => {
    const [entry] = exceptionsFromThrown(
      { name: 'NetworkError', message: 'offline', stack: 'fetchData@https://a.example/x.js:1:2' },
      handled,
    )
    expect(entry.type).toBe('NetworkError')
    expect(entry.value).toBe('offline')
    expect(entry.stacktrace?.frames[0].function).toBe('fetchData')
  })

  it('survives throwing getters instead of throwing into the capture path', () => {
    const hostile = new Error('x')
    Object.defineProperty(hostile, 'message', {
      get: () => {
        throw new Error('getter exploded')
      },
    })
    Object.defineProperty(hostile, 'cause', {
      get: () => {
        throw new Error('cause getter exploded')
      },
    })
    const values = exceptionsFromThrown(hostile, handled)
    expect(values).toHaveLength(1)
    expect(values[0].type).toBe('Error')
    expect(values[0].value).toBe('')
  })

  it('summarizes an unreadable Proxy without throwing', () => {
    const proxy = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('no keys')
        },
      },
    )
    expect(exceptionsFromThrown(proxy, handled)[0].value).toContain('(unreadable)')
  })
})

describe('splitErrorMessage', () => {
  it.each([
    ['Uncaught TypeError: x is undefined', 'TypeError', 'x is undefined'],
    ['ReferenceError: y is not defined', 'ReferenceError', 'y is not defined'],
    ['Uncaught exception: Error: boom', 'Error', 'boom'],
    ['Something broke', 'Error', 'Something broke'],
  ])('splits %j', (message, type, value) => {
    expect(splitErrorMessage(message)).toEqual({ type, value })
  })
})

describe('createEventId', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns 32 lowercase hex characters, unique per call', () => {
    const ids = new Set(Array.from({ length: 100 }, () => createEventId()))
    expect(ids.size).toBe(100)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/)
  })

  it('falls back to getRandomValues, then Math.random, keeping the UUID v4 bits', () => {
    const getRandomValues = (bytes: Uint8Array): Uint8Array => bytes.fill(0xff)
    vi.stubGlobal('crypto', { getRandomValues })
    const fromRandomValues = createEventId()
    expect(fromRandomValues).toMatch(/^[0-9a-f]{32}$/)
    expect(fromRandomValues[12]).toBe('4')
    expect(['8', '9', 'a', 'b']).toContain(fromRandomValues[16])

    vi.stubGlobal('crypto', undefined)
    const fromMathRandom = createEventId()
    expect(fromMathRandom).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/)
  })
})
