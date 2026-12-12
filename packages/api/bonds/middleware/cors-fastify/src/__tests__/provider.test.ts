import { describe, expect, it } from 'vitest'

import { corsFactory } from '../index.js'

function createCorsResponse() {
  const headers = new Map<string, string>()
  return {
    statusCode: 200,
    ended: false,
    headers,
    status(code: number) {
      this.statusCode = code
      return this
    },
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value)
    },
    getHeader(name: string) {
      return headers.get(name.toLowerCase())
    },
    end() {
      this.ended = true
    },
  }
}

describe('@molecule/api-middleware-cors-fastify', () => {
  it('refuses credentialed CORS with wildcard or open origins', () => {
    expect(() => corsFactory({ credentials: true, origin: '*' })).toThrow(
      'Credentialed CORS requires an explicit origin allowlist.',
    )
    expect(() => corsFactory({ credentials: true, origin: true })).toThrow(
      'Credentialed CORS requires an explicit origin allowlist.',
    )
  })

  it('handles credentialed preflight requests and rejects disallowed origins', async () => {
    const middleware = corsFactory({
      origin: ['https://app.example.test'],
      credentials: true,
      exposedHeaders: 'authorization, set-authorization',
    })

    const allowedRes = createCorsResponse()
    let allowedNext = false
    await middleware(
      {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.example.test',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,content-type',
        },
      },
      allowedRes,
      () => {
        allowedNext = true
      },
    )
    expect(allowedNext).toBe(false)
    expect(allowedRes.ended).toBe(true)
    expect(allowedRes.statusCode).toBe(204)
    expect(allowedRes.headers.get('access-control-allow-origin')).toBe('https://app.example.test')
    expect(allowedRes.headers.get('access-control-allow-credentials')).toBe('true')
    expect(allowedRes.headers.get('access-control-allow-headers')).toBe(
      'authorization,content-type',
    )

    const deniedRes = createCorsResponse()
    await middleware(
      {
        method: 'OPTIONS',
        headers: {
          origin: 'https://evil.example.test',
          'access-control-request-method': 'POST',
        },
      },
      deniedRes,
      () => {},
    )
    expect(deniedRes.headers.get('access-control-allow-origin')).toBeUndefined()
  })
})
