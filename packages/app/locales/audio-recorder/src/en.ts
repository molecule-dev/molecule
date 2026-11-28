import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for English. */
export const en: AudioRecorderTranslations = {
  'audioRecorder.unsupported': 'Audio recording is not supported in this browser',
  'audioRecorder.unsupportedDevice': 'Audio recording is not supported on this device',
  'audioRecorder.missingProvider':
    'Configure audio recording in setupProviders(). Import provider from {{bond}} and call setProvider(provider) from {{core}}.',
  'audioRecorder.error': 'Recording failed. Please try again.',
  'audioRecorder.permissionDenied': 'Microphone permission denied. Allow access and try again.',
  'audioRecorder.pause': 'Pause',
  'audioRecorder.resume': 'Resume',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Elapsed {{time}}',
  'audioRecorder.statusPaused': 'Paused',
  'audioRecorder.statusProcessed': 'Recorded',
  'audioRecorder.statusError': 'Error',
  'audioRecorder.statusIdle': 'Ready to record',
  'audioRecorder.group': 'Audio recorder',
  'audioRecorder.record': 'Record',
  'audioRecorder.statusRecording': 'Recording',
}
