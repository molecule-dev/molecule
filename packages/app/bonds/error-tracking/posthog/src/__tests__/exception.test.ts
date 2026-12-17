import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createUuid,
  exceptionsFromThrown,
  MAX_CAUSES,
  messageException,
  splitErrorMessage,
} from '../exception.js'

const handled = { type: 'generic', handled: true }

describe('exceptionsFromThrown', () => {
  it('converts an Error with its stack and the given mechanism', () => {
    const error = new TypeError('x is undefined')
    error.stack = 'TypeError: x is undefined\n    at run (https://app.example.com/a.js:3:4)'

    expect(exceptionsFromThrown(error, handled)).toEqual([
      {
        type: 'TypeError',
        value: 'x is undefined',
        mechanism: { type: 'generic', handled: true, synthetic: false, exception_id: 0 },
        stacktrace: {
          type: 'raw',
          frames: [
            {
              platform: 'web:javascript',
              filename: 'https://app.example.com/a.js',
              function: 'run',
              lineno: 3,
              colno: 4,
              in_app: true,
            },
          ],
        },
      },
    ])
  })

  it('lists the captured error first and links each cause to the error it caused', () => {
    const root = new Error('connection reset')
    root.stack = ''
    const middle = new Error('query failed', { cause: root })
    middle.stack = ''
    const top = new Error('order not saved', { cause: middle })
    top.stack = ''

    const list = exceptionsFromThrown(top, handled)

    expect(list.map((entry) => entry.value)).toEqual([
      'order not saved',
      'query failed',
      'connection reset',
    ])
    expect(list.map((entry) => entry.mechanism)).toEqual([
      { type: 'generic', handled: true, synthetic: false, exception_id: 0 },
      { type: 'chained', source: 'cause', synthetic: false, exception_id: 1, parent_id: 0 },
      { type: 'chained', source: 'cause', synthetic: false, exception_id: 2, parent_id: 1 },
    ])
  })

  it('stops at a cyclic cause and after MAX_CAUSES causes', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    Object.assign(a, { cause: b })
    expect(exceptionsFromThrown(a, handled).map((entry) => entry.value)).toEqual(['a', 'b'])

    let chain = new Error('root')
    for (let index = 0; index < 20; index++) chain = new Error(`level ${index}`, { cause: chain })
    expect(exceptionsFromThrown(chain, handled)).toHaveLength(MAX_CAUSES + 1)
  })

  it('marks non-Error values as synthetic with descriptive values', () => {
    expect(exceptionsFromThrown('plain text', handled)[0]).toEqual({
      type: 'Error',
      value: 'plain text',
      mechanism: { type: 'generic', handled: true, synthetic: true, exception_id: 0 },
    })
    expect(exceptionsFromThrown({ code: 1, reason: 'x' }, handled)[0].value).toBe(
      'Non-Error exception captured with keys: code, reason',
    )
    expect(exceptionsFromThrown(42, handled)[0].value).toBe(
      'Non-Error exception captured with value: 42',
    )
    const rejection = exceptionsFromThrown(undefined, handled, 'promise rejection')[0]
    expect(rejection.type).toBe('UnhandledRejection')
    expect(rejection.value).toBe('Non-Error promise rejection captured with value: undefined')
  })

  it('treats error-shaped plain objects as errors', () => {
    expect(exceptionsFromThrown({ name: 'ApiError', message: 'nope' }, handled)[0]).toMatchObject({
      type: 'ApiError',
      value: 'nope',
      mechanism: { synthetic: false },
    })
  })

  it('survives throwing getters', () => {
    const hostile = new Error('hidden')
    Object.defineProperty(hostile, 'message', {
      get(): never {
        throw new Error('getter boom')
      },
    })
    Object.defineProperty(hostile, 'cause', {
      get(): never {
        throw new Error('cause boom')
      },
    })
    expect(exceptionsFromThrown(hostile, handled)).toHaveLength(1)
    expect(exceptionsFromThrown(hostile, handled)[0].value).toBe('')
  })
})

describe('messageException', () => {
  it('builds a synthetic Message entry', () => {
    expect(messageException('Payment retried')).toEqual({
      type: 'Message',
      value: 'Payment retried',
      mechanism: { type: 'generic', handled: true, synthetic: true, exception_id: 0 },
    })
  })
})

describe('splitErrorMessage', () => {
  it('splits browser onerror messages into type and value', () => {
    expect(splitErrorMessage('Uncaught TypeError: x is undefined')).toEqual({
      type: 'TypeError',
      value: 'x is undefined',
    })
    expect(splitErrorMessage('Uncaught exception: boom')).toEqual({ type: 'Error', value: 'boom' })
    expect(splitErrorMessage('Something odd')).toEqual({ type: 'Error', value: 'Something odd' })
  })
})

describe('createUuid', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

  it('returns a dashed v4 UUID, unique per call', () => {
    const first = createUuid()
    expect(first).toMatch(UUID_V4)
    expect(createUuid()).not.toBe(first)
  })

  it('falls back to getRandomValues, then Math.random', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array): Uint8Array => bytes.fill(0),
    })
    expect(createUuid()).toBe('00000000-0000-4000-8000-000000000000')

    vi.stubGlobal('crypto', undefined)
    expect(createUuid()).toMatch(UUID_V4)
  })
})
