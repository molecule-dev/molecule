import { afterEach, expect, it } from 'vitest'

import { bond, get, unbond } from '@molecule/app-bond'

import { getProvider, hasProvider, setProvider } from '../index.js'
import type { RecordingProvider } from '../types.js'

const first: RecordingProvider = {
  async start() {
    return { status: 'discarded' }
  },
}
const alternate: RecordingProvider = {
  async start() {
    return { status: 'error', error: { code: 'unsupported' } }
  },
}

afterEach(() => {
  unbond('audio')
  unbond('audio-recording')
})

it('keeps playback wiring independent from microphone recording', () => {
  bond('audio', first)

  expect(getProvider()).toBeNull()
  expect(hasProvider()).toBe(false)
})

it('observes recording providers registered by the app and replaces them in the same slot', async () => {
  setProvider(first)
  expect(hasProvider()).toBe(true)
  expect(get<RecordingProvider>('audio-recording')).toBe(first)

  bond('audio-recording', alternate)
  expect(getProvider()).toBe(alternate)
  await expect(getProvider()?.start()).resolves.toEqual({
    status: 'error',
    error: { code: 'unsupported' },
  })
})
