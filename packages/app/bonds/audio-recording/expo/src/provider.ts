import {
  AudioModule,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
} from 'expo-audio'
import { AppState, Platform } from 'react-native'

import type { RecordingProvider } from '@molecule/app-audio-recording'
import { getLogger } from '@molecule/app-logger'

import { ExpoRecordingSession } from './session.js'

let microphoneInUse = false

/** Captures audio from the device microphone with Expo Audio. */
export const provider: RecordingProvider = {
  async start({ signal } = {}) {
    const canceled = (): boolean =>
      signal?.aborted === true || AppState.currentState === 'background'
    if (canceled()) return { status: 'discarded' }
    if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
      return { status: 'error', error: { code: 'unsupported' } }
    }
    if (microphoneInUse) {
      return {
        status: 'error',
        error: { code: 'start-failed', cause: new Error('The Expo microphone is already in use.') },
      }
    }

    microphoneInUse = true
    let modeChanged = false
    let session: ExpoRecordingSession | undefined
    const restoreMode = async (): Promise<void> => {
      try {
        if (modeChanged)
          await setAudioModeAsync({ allowsRecording: false, shouldPlayInBackground: false })
      } catch (error) {
        getLogger().warn('Could not restore Expo playback audio mode.', { error })
      } finally {
        microphoneInUse = false
      }
    }

    try {
      const permission = await requestRecordingPermissionsAsync()
      if (canceled()) return { status: 'discarded' }
      if (!permission.granted) return { status: 'error', error: { code: 'permission-denied' } }

      modeChanged = true
      if (Platform.OS === 'android') {
        // SDK 53 otherwise resumes every paused recorder on foreground. The
        // recorder and playback bond preserve their own foreground behavior.
        await setAudioModeAsync({ shouldPlayInBackground: true })
      } else {
        await setAudioModeAsync({ playsInSilentMode: true, allowsRecording: true })
      }
      if (canceled()) return { status: 'discarded' }

      const preset = RecordingPresets.HIGH_QUALITY
      // Expo's hook flattens these options before calling the native constructor.
      const recorder = new AudioModule.AudioRecorder({
        extension: preset.extension,
        sampleRate: preset.sampleRate,
        numberOfChannels: preset.numberOfChannels,
        bitRate: preset.bitRate,
        ...(Platform.OS === 'ios' ? preset.ios : preset.android),
      })
      session = new ExpoRecordingSession(recorder, restoreMode)
      await recorder.prepareToRecordAsync()
      if (canceled()) {
        await session.discard()
        return { status: 'discarded' }
      }
      if (!recorder.getStatus().canRecord) {
        throw new Error('Expo audio could not prepare the recorder.')
      }
      session.start()
      return { status: 'started', session }
    } catch (cause) {
      await session?.discard()
      if (canceled()) return { status: 'discarded' }
      return { status: 'error', error: { code: 'start-failed', cause } }
    } finally {
      if (!session) await restoreMode()
    }
  },
}
