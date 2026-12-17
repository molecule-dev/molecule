/**
 * Tests for the bond's error classes and how the API middleware sees them.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { PusherApiError, PusherAuthDeniedError, PusherWebhookError } from '../errors.js'

describe('PusherApiError', () => {
  it("quotes Pusher's plain-text explanation and has no code", () => {
    const error = new PusherApiError(403, ' App is disabled \n')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('PusherApiError')
    expect(error.message).toBe('Pusher API error 403: App is disabled')
    expect(error.status).toBe(403)
    expect(error.code).toBeUndefined()
    expect(error.body).toBe(' App is disabled \n')
  })

  it('reads a string or numeric code from a JSON body', () => {
    expect(new PusherApiError(400, '{"code":"bad_request"}').code).toBe('bad_request')
    expect(new PusherApiError(400, '{"code":4001}').code).toBe('4001')
    expect(new PusherApiError(400, '{"code":{"nested":true}}').code).toBeUndefined()
    expect(new PusherApiError(400, '"just a string"').code).toBeUndefined()
  })

  it('says so when the response had no body', () => {
    expect(new PusherApiError(502, '').message).toBe('Pusher API error 502: no response body')
  })

  it('caps the quoted detail at 500 characters but keeps the whole body', () => {
    const body = 'x'.repeat(2000)
    const error = new PusherApiError(500, body)
    expect(error.message).toBe(`Pusher API error 500: ${'x'.repeat(500)}`)
    expect(error.body).toBe(body)
  })

  it('is NOT tagged for the API middleware (Pusher status is not the caller status)', () => {
    const error = new PusherApiError(401, 'bad key')
    expect('statusCode' in error).toBe(false)
    expect('errorKey' in error).toBe(false)
  })
})

describe('PusherAuthDeniedError', () => {
  it('is tagged 403 / realtime.joinDenied with a client-safe reason', () => {
    const error = new PusherAuthDeniedError('denied')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('PusherAuthDeniedError')
    expect(error.statusCode).toBe(403)
    expect(error.errorKey).toBe('realtime.joinDenied')
    expect(error.reason).toBe('denied')
    expect(error.message).toBe('Pusher authorization denied: denied')
  })
})

describe('PusherWebhookError', () => {
  it('is tagged with its status and realtime.webhookRejected', () => {
    const cause = new SyntaxError('bad')
    const error = new PusherWebhookError(400, 'not JSON', { cause })
    expect(error.name).toBe('PusherWebhookError')
    expect(error.statusCode).toBe(400)
    expect(error.errorKey).toBe('realtime.webhookRejected')
    expect(error.cause).toBe(cause)
    expect(new PusherWebhookError(401, 'bad signature').statusCode).toBe(401)
  })
})
