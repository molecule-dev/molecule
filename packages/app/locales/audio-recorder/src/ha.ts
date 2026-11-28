import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ha. */
export const ha: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Ba a tallafawa rikodin sauti a cikin wannan burauzar ba',
  'audioRecorder.unsupportedDevice': 'Ba a tallafa wa rikodin sauti a kan wannan na’ura ba',
  'audioRecorder.missingProvider':
    'Saita rikodin sauti a cikin setupProviders(). Shigo da provider daga {{bond}} kuma kira setProvider(provider) daga {{core}} a cikin setupProviders().',
  'audioRecorder.error': 'Rikodin ya gaza. Da fatan za a sake gwadawa.',
  'audioRecorder.permissionDenied':
    'An hana izinin makirufo. Bada izinin shiga sannan a sake gwadawa.',
  'audioRecorder.pause': 'Dakatar da',
  'audioRecorder.resume': 'Ci gaba da karatu',
  'audioRecorder.stop': 'Tsaya',
  'audioRecorder.elapsed': 'Ya shuɗe {{time}}',
  'audioRecorder.statusPaused': 'An Dakatar',
  'audioRecorder.statusProcessed': 'An yi rikodin',
  'audioRecorder.statusError': 'Kuskure',
  'audioRecorder.statusIdle': 'A shirye don yin rikodi',
  'audioRecorder.group': 'Mai rikodin sauti',
  'audioRecorder.record': 'Rikodi',
  'audioRecorder.statusRecording': 'Rikodi',
}
