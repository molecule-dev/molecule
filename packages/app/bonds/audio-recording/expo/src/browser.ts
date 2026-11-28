import type { RecordingProvider } from '@molecule/app-audio-recording'
import { provider as mediaRecorder } from '@molecule/app-audio-recording-media-recorder'

/** Uses the browser microphone when an Expo app runs on the web. */
export const provider: RecordingProvider = mediaRecorder
