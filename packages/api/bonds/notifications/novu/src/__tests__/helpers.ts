/**
 * Shared test helpers: a typed `fetch` mock and readers for the requests it saw.
 *
 * @module
 */

import { vi } from 'vitest'

/** The `fetch` mock every test stubs onto `globalThis`. */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/**
 * Builds a JSON `Response` the way Novu answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Builds Novu's answer to a processed trigger.
 * @param transactionId - The transaction ID Novu returns.
 * @returns The response.
 */
export const processedTrigger = (transactionId = 'tx-1'): Response =>
  jsonResponse(201, { data: { acknowledged: true, status: 'processed', transactionId } })

/** One request the provider made. */
export interface SeenRequest {
  url: string
  method: string | undefined
  redirect: RequestRedirect | undefined
  headers: Headers
  body: unknown
  signal: AbortSignal | null | undefined
}

/**
 * Reads one request the provider made.
 * @param index - Which fetch call (default: the first).
 * @returns Its URL, method, headers and parsed JSON body.
 */
export const requestAt = (index = 0): SeenRequest => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    method: init?.method,
    redirect: init?.redirect,
    headers: new Headers(init?.headers),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    signal: init?.signal,
  }
}

/**
 * Captures the rejection of a promise that must reject.
 * @param promise - The promise.
 * @returns What it rejected with.
 */
export const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

/**
 * Makes `fetch` hang until its abort signal fires, then reject like a real abort.
 */
export const hangUntilAborted = (): void => {
  mockFetch.mockImplementation(
    (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'))
        })
      }),
  )
}
