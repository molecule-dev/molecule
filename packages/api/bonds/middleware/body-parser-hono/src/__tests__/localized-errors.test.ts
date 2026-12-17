import { beforeEach, describe, expect, it, vi } from 'vitest'

import { addTranslations, createSimpleI18nProvider, setProvider } from '@molecule/api-i18n'

import { jsonParserFactory, provider } from '../index.js'

// This file bonds an i18n provider, so it is kept apart from the tests that rely on the defaults.

function createResponse() {
  const response = {
    statusCode: 0,
    payload: undefined as unknown,
    status(code: number) {
      response.statusCode = code
      return response
    },
    send(body: unknown) {
      response.payload = body
    },
  }
  return response
}

function post(body: string, contentType: string): Request {
  return new Request('https://api.example.test/echo', {
    method: 'POST',
    headers: { 'content-type': contentType },
    body,
  })
}

beforeEach(() => {
  vi.resetAllMocks()
  setProvider(createSimpleI18nProvider('en'))
  addTranslations('en', {
    'middleware.error.payloadTooLarge': 'Translated: too large.',
    'middleware.error.badRequest': 'Translated: bad request.',
  })
})

describe('@molecule/api-middleware-body-parser-hono translated errors', () => {
  it('translates the form answer and keeps the error key stable', async () => {
    const response = createResponse()
    const next = vi.fn<(error?: unknown) => void>()
    const fields = Array.from({ length: 101 }, (_value, index) => `f${index}=1`).join('&')

    await Promise.resolve(
      provider({ fetchRequest: post(fields, 'application/x-www-form-urlencoded') }, response, next),
    )

    expect(next).not.toHaveBeenCalled()
    expect(response.statusCode).toBe(413)
    expect(response.payload).toEqual({
      error: 'Translated: too large.',
      errorKey: 'middleware.error.payloadTooLarge',
    })
  })

  it('translates the message of a forwarded JSON error and keeps the error key stable', async () => {
    const next = vi.fn<(error?: unknown) => void>()

    await Promise.resolve(
      provider({ fetchRequest: post('{"broken":', 'application/json') }, createResponse(), next),
    )
    await Promise.resolve(
      jsonParserFactory({ limit: 4 })(
        { fetchRequest: post('{"a":"too long"}', 'application/json') },
        createResponse(),
        next,
      ),
    )

    expect(next).toHaveBeenCalledTimes(2)
    expect(next.mock.calls[0][0]).toMatchObject({
      message: 'Translated: bad request.',
      statusCode: 400,
      errorKey: 'middleware.error.badRequest',
    })
    expect(next.mock.calls[1][0]).toMatchObject({
      message: 'Translated: too large.',
      statusCode: 413,
      errorKey: 'middleware.error.payloadTooLarge',
    })
  })
})
