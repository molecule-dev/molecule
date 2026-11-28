// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  type AudioRecording,
  type RecordingProvider,
  type RecordingResult,
  type RecordingSession,
  type RecordingStartResult,
  setProvider,
} from '@molecule/app-audio-recording'
import { unbond } from '@molecule/app-bond'
import { setClassMap } from '@molecule/app-ui'
import { classMap } from '@molecule/app-ui-tailwind'

import { AudioRecorder } from '../native.js'

vi.mock('react-native', () => vi.importActual('react-native-web'))
vi.mock('react-native-svg', () => ({ Svg: () => null }))
vi.mock('react-native-url-polyfill', () => ({ URL }))
vi.mock('@react-native-community/slider', () => ({ default: () => null }))

function fakeSession() {
  const { promise: result, resolve: complete } = Promise.withResolvers<RecordingResult>()
  const discard = vi.fn(async () => {
    complete({ status: 'discarded' })
  })
  const session = {
    result,
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
    discard,
    getDurationSeconds: vi.fn(() => 0),
  } satisfies RecordingSession
  return { session, complete }
}

function fakeRecording(durationSeconds: number): AudioRecording {
  const blob = new Blob(['device bytes'], { type: 'audio/mp4' })
  return {
    blob,
    mimeType: blob.type,
    durationSeconds,
    file: {
      name: 'device.m4a',
      size: blob.size,
      type: blob.type,
      arrayBuffer: () => blob.arrayBuffer(),
      appendTo: (form, field) => form.append(field, blob, 'device.m4a'),
    },
  }
}

beforeEach(() => {
  setClassMap(classMap)
})

afterEach(() => {
  cleanup()
  unbond('audio-recording')
  vi.useRealTimers()
})

it('shows native setup instructions if Record is pressed without a recording bond', async () => {
  const onError = vi.fn()
  const onRecorded = vi.fn()
  render(<AudioRecorder onError={onError} onRecorded={onRecorded} />)
  expect(onError).not.toHaveBeenCalled()

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  })

  expect(screen.getByTestId('audio-recorder-error').textContent).toContain('setupProviders()')
  expect(onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      message: expect.stringContaining('@molecule/app-audio-recording-expo'),
    }),
  )
  expect(onRecorded).not.toHaveBeenCalled()
})

it('requests permission on Record and serializes repeated presses during acquisition', async () => {
  const { session } = fakeSession()
  const { promise, resolve } = Promise.withResolvers<RecordingStartResult>()
  const start = vi.fn<RecordingProvider['start']>(() => promise)
  setProvider({ start })
  render(<AudioRecorder mimeType="audio/ogg" onRecorded={vi.fn()} />)

  expect(start).not.toHaveBeenCalled()
  const record = screen.getByRole('button', { name: 'Record' })
  fireEvent.click(record)
  fireEvent.click(record)
  expect(start).toHaveBeenCalledExactlyOnceWith({
    mimeType: 'audio/ogg',
    signal: expect.any(AbortSignal),
  })

  await act(async () => resolve({ status: 'started', session }))
  expect(screen.getByTestId('audio-recorder-status').textContent).toBe('Recording')
  expect(screen.getByRole('button', { name: 'Pause' })).toBeDefined()
})

it('counts active duration and handles a timer, stop press and native completion once', async () => {
  vi.useFakeTimers()
  const { session, complete } = fakeSession()
  const start = vi.fn<RecordingProvider['start']>(async () => ({ status: 'started', session }))
  setProvider({ start })
  const onRecorded = vi.fn()
  render(<AudioRecorder maxDurationSeconds={2} onRecorded={onRecorded} />)

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  })
  session.getDurationSeconds.mockReturnValue(1.25)
  act(() => vi.advanceTimersByTime(250))
  expect(screen.getByText('0:01').textContent).toBe('0:01')

  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  expect(session.pause).toHaveBeenCalledTimes(1)
  expect(screen.getByTestId('audio-recorder-status').textContent).toBe('Paused')
  act(() => vi.advanceTimersByTime(4000))
  expect(screen.getByText('0:01').textContent).toBe('0:01')
  expect(session.stop).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
  expect(session.resume).toHaveBeenCalledTimes(1)
  session.getDurationSeconds.mockReturnValue(2)
  act(() => vi.advanceTimersByTime(750))
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  expect(session.stop).toHaveBeenCalledTimes(1)
  expect(onRecorded).not.toHaveBeenCalled()

  const recording = fakeRecording(2)
  await act(async () => complete({ status: 'recorded', recording }))
  expect(onRecorded).toHaveBeenCalledExactlyOnceWith(recording)
  expect(screen.getByTestId('audio-recorder-status').textContent).toBe('Recorded')
  expect(screen.getByText('0:02').textContent).toBe('0:02')
})

it('aborts pending acquisition and discards a late session on unmount', async () => {
  const { session } = fakeSession()
  const { promise, resolve } = Promise.withResolvers<RecordingStartResult>()
  const start = vi.fn<RecordingProvider['start']>(() => promise)
  setProvider({ start })
  const onRecorded = vi.fn()
  const { unmount } = render(<AudioRecorder onRecorded={onRecorded} />)

  fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  const signal = start.mock.calls[0]?.[0]?.signal
  expect(signal?.aborted).toBe(false)
  unmount()
  expect(signal?.aborted).toBe(true)
  await act(async () => resolve({ status: 'started', session }))
  expect(session.discard).toHaveBeenCalledTimes(1)
  expect(onRecorded).not.toHaveBeenCalled()
})

it('discards an active recording and ignores its pending completion when unmounted', async () => {
  const { session, complete } = fakeSession()
  setProvider({
    async start() {
      return { status: 'started', session }
    },
  })
  const onRecorded = vi.fn()
  const { unmount } = render(<AudioRecorder onRecorded={onRecorded} />)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  })

  complete({ status: 'recorded', recording: fakeRecording(2) })
  unmount()
  await act(async () => undefined)
  expect(session.discard).toHaveBeenCalledTimes(1)
  expect(onRecorded).not.toHaveBeenCalled()
})

it('releases a bond session when reading active duration fails', async () => {
  vi.useFakeTimers()
  const { session } = fakeSession()
  const failure = new Error('Recorder clock failed')
  session.getDurationSeconds.mockImplementation(() => {
    throw failure
  })
  const start = vi.fn<RecordingProvider['start']>(async () => ({ status: 'started', session }))
  setProvider({ start })
  const onError = vi.fn()
  const onRecorded = vi.fn()
  render(<AudioRecorder onError={onError} onRecorded={onRecorded} />)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Record' }))
  })

  expect(() => act(() => vi.advanceTimersByTime(250))).not.toThrow()
  expect(session.discard).toHaveBeenCalledTimes(1)
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
  expect(screen.getByTestId('audio-recorder-status').textContent).toBe('Error')
  expect(onRecorded).not.toHaveBeenCalled()
})
