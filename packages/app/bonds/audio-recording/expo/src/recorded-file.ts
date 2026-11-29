import type { AudioRecording } from '@molecule/app-audio-recording'

const MIME_TYPE = 'audio/mp4'

interface ReadableBlob extends Blob {
  arrayBuffer(): Promise<ArrayBuffer>
  bytes(): Promise<Uint8Array<ArrayBuffer>>
  text(): Promise<string>
  stream(): ReadableStream<Uint8Array<ArrayBuffer>>
  slice(start?: number, end?: number, type?: string): ReadableBlob
}

/**
 * Reads an Expo cache file into React Native's native Blob store. Android's
 * local URI handler emits data and completion without an HTTP status.
 */
function readNativeBlob(uri: string, signal: AbortSignal): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Recording file read was canceled.'))
      return
    }

    const request = new XMLHttpRequest()
    const abort = (): void => request.abort()
    request.onloadend = () => signal.removeEventListener('abort', abort)
    request.onabort = () => reject(new Error('Recording file read was canceled.'))
    request.onerror = () => reject(new Error('The recording file could not be read.'))
    request.onload = () => {
      const response: unknown = request.response
      if (!(response instanceof Blob) || response.size <= 0) {
        reject(new Error('The recording file did not contain audio bytes.'))
        return
      }
      resolve(response)
    }

    request.open('GET', uri)
    request.responseType = 'blob'
    signal.addEventListener('abort', abort, { once: true })
    try {
      request.send()
    } catch (error) {
      signal.removeEventListener('abort', abort)
      reject(error)
    }
  })
}

/** Adds Blob reads RN 0.79 delegates to the native FileReader. */
function withReads(blob: Blob): ReadableBlob {
  const slice = blob.slice.bind(blob)
  const offset = (value: number): number => {
    const index = Math.trunc(value) || 0
    return Math.min(blob.size, Math.max(0, index < 0 ? blob.size + index : index))
  }
  const arrayBuffer = (): Promise<ArrayBuffer> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => {
        if (reader.result instanceof ArrayBuffer) {
          resolve(reader.result)
        } else {
          reject(new Error('The recording Blob could not be read as bytes.'))
        }
      }
      reader.onerror = () =>
        reject(reader.error ?? new Error('The recording Blob could not be read.'))
      reader.readAsArrayBuffer(blob)
    })
  const bytes = async (): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await arrayBuffer())

  const readable = Object.assign(blob, {
    arrayBuffer,
    bytes,
    async text(): Promise<string> {
      if (typeof TextDecoder === 'undefined') {
        throw new Error('TextDecoder is not available in this runtime.')
      }
      return new TextDecoder().decode(await bytes())
    },
    stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
      if (typeof ReadableStream === 'undefined') {
        throw new Error('ReadableStream is not available in this runtime.')
      }
      return new ReadableStream({
        async start(controller) {
          controller.enqueue(await bytes())
          controller.close()
        },
      })
    },
    slice(start = 0, end = blob.size, type = ''): ReadableBlob {
      const from = offset(start)
      const to = Math.max(from, offset(end))
      const mimeType = /^[\x20-\x7e]*$/.test(type) ? type.toLowerCase() : ''
      return withReads(slice(from, to, mimeType))
    },
  })
  // Keep native metadata and JavaScript methods out of RN FormData's object spread.
  for (const key of Object.keys(readable))
    Object.defineProperty(readable, key, { enumerable: false })
  return readable
}

/**
 * Wraps finished AAC bytes for raw Blob uploads and React Native multipart.
 *
 * @param uri - Finalized cache file URI.
 * @param durationSeconds - Active duration in whole seconds.
 * @param signal - Cancels the read when the session is discarded.
 * @returns The audio bytes and compatible portable file.
 */
export async function readRecording(
  uri: string,
  durationSeconds: number,
  signal: AbortSignal,
): Promise<AudioRecording> {
  const nativeBlob = await readNativeBlob(uri, signal)
  // slice applies the MIME type to the native Blob metadata consumed by fetch.
  const blob = withReads(nativeBlob.slice(0, nativeBlob.size, MIME_TYPE))
  const name = uri.split('/').pop() || 'recording.m4a'
  const part = { uri, name, type: MIME_TYPE }
  // RN FormData spreads own properties. Expo also sets name when append passes a filename.
  Object.assign(blob, { uri, name })
  Object.defineProperty(blob, 'type', { value: MIME_TYPE, enumerable: true })

  return {
    blob,
    mimeType: MIME_TYPE,
    durationSeconds,
    file: {
      name,
      type: MIME_TYPE,
      size: blob.size,
      arrayBuffer: blob.arrayBuffer,
      appendTo(form, field) {
        form.append(field, part)
      },
    },
  }
}
