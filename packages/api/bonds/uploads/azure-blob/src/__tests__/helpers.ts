/**
 * Shared fixtures for the Azure Blob uploads tests: a fake account, a recorder for the requests
 * handed to the stubbed `fetch`, and canned Azure responses. No network is ever used.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import type { Mock } from 'vitest'
import { expect } from 'vitest'

import { sharedKeyStringToSign } from '../signing.js'

export const ACCOUNT = 'myacct'
export const KEY = Buffer.from('molecule-test-account-key-0123456789', 'utf8').toString('base64')
export const CONTAINER = 'uploads'
export const VALID_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export type FetchMock = Mock<typeof fetch>

export interface SentRequest {
  url: URL
  method: string
  headers: Record<string, string>
  body: Buffer | undefined
  redirect: RequestRedirect | undefined
  signal: AbortSignal | undefined
}

/** The request the stubbed fetch received on its `index`th call. */
export function sentRequest(mockFetch: FetchMock, index: number): SentRequest {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch was not called ${index + 1} time(s)`)
  const [input, init] = call
  const rawBody = init?.body
  return {
    url: new URL(String(input)),
    method: init?.method ?? 'GET',
    headers: { ...(init?.headers as Record<string, string>) },
    body: rawBody instanceof Uint8Array ? Buffer.from(rawBody) : undefined,
    redirect: init?.redirect,
    signal: init?.signal ?? undefined,
  }
}

/** HMAC-SHA256 of `text` under a base64 key, as base64. */
export function hmac(key: string, text: string): string {
  return createHmac('sha256', Buffer.from(key, 'base64')).update(text, 'utf8').digest('base64')
}

/**
 * Asserts the request carries the version, a date and a SharedKey signature that matches its
 * own method, URL and headers, and returns the string that was signed.
 */
export function expectSigned(request: SentRequest, accountName = ACCOUNT, key = KEY): string {
  expect(request.headers['x-ms-version']).toBe('2023-11-03')
  expect(request.headers['x-ms-date']).toMatch(
    /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  )
  const { authorization, ...signedHeaders } = request.headers
  const stringToSign = sharedKeyStringToSign(accountName, {
    method: request.method,
    url: request.url,
    headers: signedHeaders,
    contentLength: request.body?.length ?? 0,
  })
  expect(authorization).toBe(`SharedKey ${accountName}:${hmac(key, stringToSign)}`)
  return stringToSign
}

/** An Azure error response: the `x-ms-error-code` header plus the XML body Azure sends. */
export function azureError(status: number, code: string, message = 'Something failed.'): Response {
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${message}\nRequestId:00000000-0000-0000-0000-000000000000\nTime:2026-12-17T10:00:00.0000000Z</Message></Error>`,
    { status, headers: { 'x-ms-error-code': code, 'content-type': 'application/xml' } },
  )
}

/** A bodiless Azure error response, as a HEAD request gets. */
export function azureHeadError(status: number, code: string): Response {
  return new Response(null, { status, headers: { 'x-ms-error-code': code } })
}

/** `201 Created`, as `Put Blob`, `Put Block` and `Put Block List` answer. */
export function created(): Response {
  return new Response(null, { status: 201 })
}

/** `202 Accepted`, as `Delete Blob` answers. */
export function accepted(): Response {
  return new Response(null, { status: 202 })
}

/** A fetch implementation that never answers, rejecting with the signal's reason once aborted. */
export function hangUntilAborted(
  _input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    if (!signal) return
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

/** Reads a stream to the end as UTF-8 text. */
export async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A network failure as undici's fetch throws it. */
export function networkFailure(code: string): TypeError {
  return Object.assign(new TypeError('fetch failed'), { cause: { code } })
}
