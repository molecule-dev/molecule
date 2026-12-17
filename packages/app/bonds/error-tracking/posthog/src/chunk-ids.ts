/**
 * Source map chunk ids injected by `posthog-cli sourcemap inject`.
 *
 * The CLI adds a snippet to every bundle chunk that runs
 * `globalThis._posthogChunkIds[new Error().stack] = '<chunk id>'`. The
 * innermost frame of that stack is the chunk's own script URL, so parsing
 * each key gives a script URL -> chunk id map. A frame carrying `chunk_id`
 * lets PostHog pick the source map uploaded for that chunk.
 *
 * @module
 */

import { parseStackFrames } from './stack.js'
import type { PostHogStackFrame } from './types.js'

let cachedSource: object | undefined
let cachedSize = -1
let cachedMap: Map<string, string> | undefined

/**
 * Reads `globalThis._posthogChunkIds` into a script URL -> chunk id map.
 * Chunks loaded later add keys, so the map is rebuilt when the key count
 * changes. Never throws.
 *
 * @returns The map, or `undefined` when no chunk ids were injected.
 */
export const chunkIdsByFilename = (): Map<string, string> | undefined => {
  try {
    const injected: unknown = Reflect.get(globalThis, '_posthogChunkIds')
    if (injected === null || typeof injected !== 'object') return undefined
    const entries = Object.entries(injected)
    if (injected === cachedSource && entries.length === cachedSize) return cachedMap
    const map = new Map<string, string>()
    for (const [stack, chunkId] of entries) {
      if (typeof chunkId !== 'string' || !chunkId) continue
      const frames = parseStackFrames(stack)
      const filename = frames[frames.length - 1]?.filename
      if (filename) map.set(filename, chunkId)
    }
    cachedSource = injected
    cachedSize = entries.length
    cachedMap = map
    return map
  } catch (_error) {
    // A hostile or half-written global (a Proxy, a throwing getter): send frames without chunk ids.
    return undefined
  }
}

/**
 * Sets `chunk_id` on every frame whose script has an injected chunk id.
 *
 * @param frames - Frames to update in place.
 * @param chunkIds - The map from {@link chunkIdsByFilename}.
 */
export const applyChunkIds = (
  frames: PostHogStackFrame[],
  chunkIds: Map<string, string> | undefined,
): void => {
  if (!chunkIds || chunkIds.size === 0) return
  for (const frame of frames) {
    const chunkId = frame.filename === undefined ? undefined : chunkIds.get(frame.filename)
    if (chunkId) frame.chunk_id = chunkId
  }
}
