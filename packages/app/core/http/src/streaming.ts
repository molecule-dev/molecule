/**
 * A streaming fetch for browser and Expo apps. Metro selects the native entry on devices.
 * @module
 */

/** Byte stream exposed by the browser and Expo fetch responses. */
export interface StreamingBody {
  /** Acquire a reader until the stream finishes or the caller releases it. */
  getReader(): {
    read(): Promise<{ done: true } | { done: false; value: Uint8Array }>
    releaseLock(): void
  }
}

/** Response operations shared by the streaming fetch implementations. */
export type StreamingResponse = Pick<
  Response,
  'headers' | 'json' | 'ok' | 'status' | 'statusText' | 'text'
> & { body: StreamingBody | null }

/** Request options supported by both streaming fetch implementations. */
export interface StreamingRequest {
  /** The HTTP method. */
  method?: string
  /** Request headers. */
  headers?: Record<string, string>
  /** The serialized request body. */
  body?: string
  /** Aborts a request and its in-flight response stream. */
  signal?: AbortSignal
}

/** Fetch a response whose body can be read incrementally. */
export type StreamingFetch = (url: string, init?: StreamingRequest) => Promise<StreamingResponse>

/** Fetch a streaming response using the browser or Node fetch implementation. */
export const fetchStream: StreamingFetch = (url, init) => fetch(url, init)

/**
 * Decode UTF-8 chunks without splitting a character when the network splits its bytes.
 *
 * @param body - The streaming response body.
 * @yields {string} A decoded chunk and any final buffered character.
 */
export async function* decodeStreamingBody(body: StreamingBody): AsyncGenerator<string> {
  const reader = body.getReader()
  try {
    const decoder = new TextDecoder()
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      yield decoder.decode(result.value, { stream: true })
    }
    const tail = decoder.decode()
    if (tail) yield tail
  } finally {
    reader.releaseLock()
  }
}
