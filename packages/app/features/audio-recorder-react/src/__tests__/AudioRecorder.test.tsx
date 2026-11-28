/**
 * Unit tests for `<AudioRecorder>` — mic permission + MediaRecorder wrapper.
 * Mocks the browser MediaRecorder + getUserMedia APIs (jsdom doesn't ship
 * either) so we can drive the lifecycle deterministically.
 *
 * @module
 */

// @vitest-environment jsdom

import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { AudioRecorder } from '../index.js'
import type { AudioRecording } from '../types.js'
import { FakeMediaRecorder, mockGetUserMedia, mockTrackStop, stream } from './browser-fixture.js'

describe('<AudioRecorder>', () => {
  it('renders idle state with a Record button', () => {
    render(<AudioRecorder onRecorded={() => {}} />)
    expect(screen.getByRole('button', { name: /record/i })).toBeDefined()
    const status = screen.getByRole('group').querySelector('[data-mol-id="audio-recorder-status"]')
    expect(status?.textContent).toContain('Ready')
  })

  it('forwards dataMolId to the wrapper', () => {
    const { container } = render(<AudioRecorder dataMolId="voice-note" onRecorded={() => {}} />)
    expect(container.querySelector('[data-mol-id="voice-note"]')).not.toBeNull()
  })

  it('starts recording when Record is clicked', async () => {
    render(<AudioRecorder onRecorded={() => {}} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    expect(mockGetUserMedia).toHaveBeenCalledTimes(1)
    expect(FakeMediaRecorder.instances).toHaveLength(1)
    expect(FakeMediaRecorder.instances[0]?.state).toBe('recording')
    expect(screen.getByRole('button', { name: /pause/i })).toBeDefined()
    expect(screen.getByRole('button', { name: /^stop$/i })).toBeDefined()
  })

  it('pauses and resumes via the buttons', async () => {
    render(<AudioRecorder onRecorded={() => {}} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    fireEvent.click(screen.getByRole('button', { name: /pause/i }))
    expect(FakeMediaRecorder.instances[0]?.state).toBe('paused')
    expect(screen.getByRole('button', { name: /resume/i })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: /resume/i }))
    expect(FakeMediaRecorder.instances[0]?.state).toBe('recording')
  })

  it('emits onRecorded with a Blob when stopped', async () => {
    const onRecorded = vi.fn()
    render(<AudioRecorder onRecorded={onRecorded} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^stop$/i }))
    })
    expect(onRecorded).toHaveBeenCalledTimes(1)
    const arg = onRecorded.mock.calls[0]?.[0]
    expect(arg.blob).toBeInstanceOf(Blob)
    expect(arg.mimeType).toBe('audio/webm')
    expect(typeof arg.durationSeconds).toBe('number')
  })

  it('uses a custom mimeType when supported', async () => {
    const onRecorded = vi.fn()
    render(<AudioRecorder mimeType="audio/ogg;codecs=opus" onRecorded={onRecorded} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^stop$/i }))
    })
    expect(onRecorded.mock.calls[0]?.[0].mimeType).toBe('audio/ogg;codecs=opus')
  })

  it('stops the underlying mic stream when recording finishes', async () => {
    render(<AudioRecorder onRecorded={() => {}} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^stop$/i }))
    })
    expect(mockTrackStop).toHaveBeenCalled()
  })

  it('shows an error message when getUserMedia rejects', async () => {
    const onError = vi.fn()
    mockGetUserMedia.mockImplementationOnce(async () => {
      throw new DOMException('Permission denied', 'NotAllowedError')
    })
    render(<AudioRecorder onRecorded={() => {}} onError={onError} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert').textContent).toMatch(/microphone/i)
  })

  it('shows an unsupported message when MediaRecorder is missing', async () => {
    vi.stubGlobal('MediaRecorder', undefined)
    const onError = vi.fn()
    render(<AudioRecorder onRecorded={() => {}} onError={onError} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert').textContent).toMatch(/not supported/i)
  })

  it('surfaces MediaRecorder error events', async () => {
    const onError = vi.fn()
    render(<AudioRecorder onRecorded={() => {}} onError={onError} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    await act(async () => {
      FakeMediaRecorder.instances[0]?.triggerError()
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('alert')).toBeDefined()
  })

  it('exposes data-state attribute reflecting the current lifecycle', async () => {
    render(<AudioRecorder onRecorded={() => {}} />)
    const wrapper = screen.getByRole('group')
    expect(wrapper.getAttribute('data-state')).toBe('idle')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /record/i }))
    })
    expect(wrapper.getAttribute('data-state')).toBe('recording')
    fireEvent.click(screen.getByRole('button', { name: /pause/i }))
    expect(wrapper.getAttribute('data-state')).toBe('paused')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^stop$/i }))
    })
    expect(wrapper.getAttribute('data-state')).toBe('processed')
  })
})

it('records an unsupported preference in the browser default and returns its portable file', async () => {
  const onRecorded = vi.fn<(recording: AudioRecording) => void>()
  const onError = vi.fn()
  render(<AudioRecorder mimeType="audio/unavailable" onRecorded={onRecorded} onError={onError} />)

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  })
  expect(onError).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  })

  expect(onRecorded).toHaveBeenCalledWith({
    blob: expect.any(Blob),
    mimeType: 'audio/webm',
    durationSeconds: 0,
    file: expect.objectContaining({ name: 'recording.webm', size: 5, type: 'audio/webm' }),
  })
})

it('releases the browser microphone granted after unmount', async () => {
  const { promise, resolve } = Promise.withResolvers<typeof stream>()
  mockGetUserMedia.mockReturnValueOnce(promise)
  const onRecorded = vi.fn()
  const onError = vi.fn()
  const { unmount } = render(<AudioRecorder onRecorded={onRecorded} onError={onError} />)
  fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  unmount()

  await act(async () => resolve(stream))
  expect(mockTrackStop).toHaveBeenCalledTimes(1)
  expect(FakeMediaRecorder.instances).toHaveLength(0)
  expect(onRecorded).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
})
