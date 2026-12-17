import { afterEach, describe, expect, it, vi } from 'vitest'

import { applyChunkIds, chunkIdsByFilename } from '../chunk-ids.js'
import { exceptionsFromThrown } from '../exception.js'
import type { PostHogStackFrame } from '../types.js'

const MAIN = 'https://app.example.com/assets/main-abc.js'
const LAZY = 'https://app.example.com/assets/lazy-def.js'

/** The stack the injected snippet records: `new Error().stack` evaluated inside the chunk. */
const chunkStack = (filename: string): string => `Error\n    at ${filename}:1:20`

describe('source map chunk ids', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns undefined when nothing was injected', () => {
    vi.stubGlobal('_posthogChunkIds', undefined)
    expect(chunkIdsByFilename()).toBeUndefined()
  })

  it('maps each chunk script URL to its injected id and picks up chunks loaded later', () => {
    const injected: Record<string, string> = { [chunkStack(MAIN)]: 'chunk-main' }
    vi.stubGlobal('_posthogChunkIds', injected)
    expect(chunkIdsByFilename()).toEqual(new Map([[MAIN, 'chunk-main']]))

    injected[chunkStack(LAZY)] = 'chunk-lazy'
    expect(chunkIdsByFilename()).toEqual(
      new Map([
        [MAIN, 'chunk-main'],
        [LAZY, 'chunk-lazy'],
      ]),
    )
  })

  it('sets chunk_id on frames of known scripts only', () => {
    const frames: PostHogStackFrame[] = [
      { platform: 'web:javascript', filename: MAIN, function: 'a' },
      { platform: 'web:javascript', filename: 'https://cdn.example.com/x.js', function: 'b' },
      { platform: 'web:javascript', function: 'c' },
    ]
    applyChunkIds(frames, new Map([[MAIN, 'chunk-main']]))
    expect(frames.map((frame) => frame.chunk_id)).toEqual(['chunk-main', undefined, undefined])
  })

  it('attaches chunk ids to captured exception frames', () => {
    vi.stubGlobal('_posthogChunkIds', { [chunkStack(MAIN)]: 'chunk-main' })
    const error = new Error('boom')
    error.stack = `Error: boom\n    at render (${MAIN}:10:5)`

    const [entry] = exceptionsFromThrown(error, { type: 'generic', handled: true })
    expect(entry.stacktrace?.frames[0].chunk_id).toBe('chunk-main')
  })

  it('ignores a hostile global instead of throwing', () => {
    vi.stubGlobal(
      '_posthogChunkIds',
      new Proxy(
        {},
        {
          ownKeys(): never {
            throw new Error('trap')
          },
        },
      ),
    )
    expect(chunkIdsByFilename()).toBeUndefined()
  })
})
