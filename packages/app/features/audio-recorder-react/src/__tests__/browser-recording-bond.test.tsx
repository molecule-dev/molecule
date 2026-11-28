import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { type RecordingProvider, setProvider } from '@molecule/app-audio-recording'

import { AudioRecorder } from '../index.js'
import { mockGetUserMedia } from './browser-fixture.js'

it('honors the app recording bond in the browser entry', async () => {
  const denied = new Error('The app provider denied recording')
  const start = vi.fn<RecordingProvider['start']>(async () => ({
    status: 'error',
    error: { code: 'permission-denied', cause: denied },
  }))
  setProvider({ start })
  const onError = vi.fn()
  render(<AudioRecorder mimeType="audio/ogg" onRecorded={vi.fn()} onError={onError} />)

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  })

  expect(start).toHaveBeenCalledWith({ mimeType: 'audio/ogg', signal: expect.any(AbortSignal) })
  expect(onError).toHaveBeenCalledOnce()
  expect(onError).toHaveBeenCalledWith(denied)
  expect(mockGetUserMedia).not.toHaveBeenCalled()
})
