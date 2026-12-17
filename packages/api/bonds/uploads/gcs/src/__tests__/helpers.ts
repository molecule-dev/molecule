/**
 * Shared fixtures for the Cloud Storage bond's tests: a service account key generated at runtime
 * (never a key in the source), canned Google responses, and readers for what `fetch` was sent.
 *
 * @module
 */

import { createVerify, generateKeyPairSync } from 'node:crypto'

/** An RSA key pair standing in for a service account key, made fresh for each test run. */
export const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

/** The service account email the tests sign with. */
export const CLIENT_EMAIL = 'uploads@test-project.iam.gserviceaccount.com'

/** Google's token endpoint, the default `token_uri`. */
export const TOKEN_URI = 'https://oauth2.googleapis.com/token'

/** The token the canned token endpoint hands out. */
export const ACCESS_TOKEN = 'ya29.test-token'

/** A file id of the shape `upload()` mints. */
export const FILE_ID = 'abcdef01-2345-4567-89ab-cdef01234567'

/**
 * A service account key file's JSON with the test key.
 * @param overrides - Fields to replace or add.
 * @returns The JSON text.
 */
export const serviceAccountJson = (overrides: Record<string, string> = {}): string =>
  JSON.stringify({
    type: 'service_account',
    project_id: 'test-project',
    client_email: CLIENT_EMAIL,
    private_key: keys.privateKey,
    token_uri: TOKEN_URI,
    ...overrides,
  })

/**
 * A JSON response.
 * @param body - The value to send.
 * @param status - The HTTP status.
 * @returns The response.
 */
export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=UTF-8' },
  })

/**
 * The token endpoint's success answer.
 * @param token - The access token.
 * @param expiresIn - Its lifetime in seconds.
 * @returns The response.
 */
export const tokenResponse = (token = ACCESS_TOKEN, expiresIn = 3600): Response =>
  jsonResponse({ access_token: token, expires_in: expiresIn, token_type: 'Bearer' })

/**
 * A Cloud Storage JSON API error answer.
 * @param status - The HTTP status.
 * @param message - The error message.
 * @param reason - The error reason.
 * @returns The response.
 */
export const gcsErrorResponse = (status: number, message: string, reason: string): Response =>
  jsonResponse(
    { error: { code: status, message, errors: [{ message, domain: 'global', reason }] } },
    status,
  )

/**
 * Reads a request body `fetch` was given, whatever its form.
 * @param init - The request options.
 * @returns The body bytes.
 */
export async function bodyBytes(init: RequestInit | undefined): Promise<Buffer> {
  const body = init?.body
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (typeof body === 'string') return Buffer.from(body)
  return Buffer.from(await new Response(body).arrayBuffer())
}

/**
 * Reads an upload body like a server: to its end, or rejects with the abort reason as soon as
 * the request is aborted (as Node's `fetch` does), then answers.
 * @param init - The request options.
 * @param respond - Builds the answer from the received bytes.
 * @returns The answer, or a rejection when the request was aborted first.
 */
export function receive(
  init: RequestInit | undefined,
  respond: (payload: Buffer) => Response | Promise<Response>,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = init?.signal ?? undefined
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    bodyBytes(init).then(async (payload) => resolve(await respond(payload)), reject)
  })
}

/** One part of a `multipart/related` upload body. */
export interface UploadPart {
  /** The part's headers, lower-cased names. */
  headers: Record<string, string>
  /** The part's bytes. */
  body: Buffer
}

/**
 * Splits a `multipart/related` body into its parts.
 * @param payload - The body bytes.
 * @param contentType - The request's `content-type` (carries the boundary).
 * @returns The parts, in order.
 */
export function parseMultipart(payload: Buffer, contentType: string): UploadPart[] {
  const boundary = /boundary=([^;]+)/.exec(contentType)?.[1]
  if (!boundary) throw new Error(`no boundary in ${contentType}`)
  // latin1 maps every byte to one character and back, so binary data survives the split.
  const text = payload.toString('latin1')
  if (!text.endsWith(`\r\n--${boundary}--\r\n`)) throw new Error('unterminated multipart body')
  return text
    .slice(0, -`\r\n--${boundary}--\r\n`.length)
    .split(`--${boundary}\r\n`)
    .slice(1)
    .map((raw, index, all) => {
      const split = raw.indexOf('\r\n\r\n')
      const headers: Record<string, string> = {}
      for (const line of raw.slice(0, split).split('\r\n')) {
        const colon = line.indexOf(':')
        headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
      }
      // Every part but the last ends with the CRLF that precedes the next delimiter.
      const content = raw.slice(split + 4, index < all.length - 1 ? -2 : undefined)
      return { headers, body: Buffer.from(content, 'latin1') }
    })
}

/**
 * The header a request was sent with.
 * @param init - The request options.
 * @param name - The header name.
 * @returns The value, or `undefined`.
 */
export const headerOf = (init: RequestInit | undefined, name: string): string | undefined =>
  new Headers(init?.headers).get(name) ?? undefined

/**
 * Decodes a compact JWT and checks its RS256 signature against the test key.
 * @param jwt - The compact JWS.
 * @returns The header, the claims, and whether the signature verifies.
 */
export function decodeJwt(jwt: string): {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  valid: boolean
} {
  const [header, claims, signature] = jwt.split('.')
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${header}.${claims}`)
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >,
    valid: verifier.verify(keys.publicKey, Buffer.from(signature, 'base64url')),
  }
}

/**
 * Whether `signatureHex` is the test key's RSA-SHA256 signature of `data`.
 * @param data - The signed text.
 * @param signatureHex - The signature, hex-encoded.
 * @returns `true` when it verifies.
 */
export const verifiesHex = (data: string, signatureHex: string): boolean => {
  const verifier = createVerify('RSA-SHA256')
  verifier.update(data)
  return verifier.verify(keys.publicKey, Buffer.from(signatureHex, 'hex'))
}

/**
 * Reads a Node readable stream to its end.
 * @param stream - The stream.
 * @returns Its bytes.
 */
export async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks)
}
