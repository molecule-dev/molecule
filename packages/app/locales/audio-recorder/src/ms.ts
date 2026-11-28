import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ms. */
export const ms: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Jeda',
  'audioRecorder.resume': 'Sambung semula',
  'audioRecorder.statusPaused': 'Dijeda',
  'audioRecorder.unsupported': 'Rakaman audio tidak disokong dalam pelayar ini',
  'audioRecorder.unsupportedDevice': 'Rakaman audio tidak disokong pada peranti ini',
  'audioRecorder.missingProvider':
    'Konfigurasikan rakaman audio dalam setupProviders(). Import provider daripada {{bond}} dan panggil setProvider(provider) daripada {{core}} dalam setupProviders().',
  'audioRecorder.error': 'Rakaman gagal. Sila cuba lagi.',
  'audioRecorder.permissionDenied': 'Kebenaran mikrofon ditolak. Benarkan akses dan cuba lagi.',
  'audioRecorder.stop': 'Berhenti',
  'audioRecorder.elapsed': 'Berlalu {{time}}',
  'audioRecorder.statusProcessed': 'Dirakam',
  'audioRecorder.statusError': 'Ralat',
  'audioRecorder.statusIdle': 'Bersedia untuk dirakam',
  'audioRecorder.group': 'Perakam audio',
  'audioRecorder.record': 'Rekod',
  'audioRecorder.statusRecording': 'Rakaman',
}
