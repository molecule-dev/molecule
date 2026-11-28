import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for sq. */
export const sq: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Regjistrimi audio nuk mbështetet në këtë shfletues',
  'audioRecorder.unsupportedDevice': 'Regjistrimi audio nuk mbështetet në këtë pajisje',
  'audioRecorder.missingProvider':
    'Konfiguro regjistrimin audio në setupProviders(). Importo provider nga {{bond}} dhe thirr setProvider(provider) nga {{core}} në setupProviders().',
  'audioRecorder.error': 'Regjistrimi dështoi. Ju lutemi provoni përsëri.',
  'audioRecorder.permissionDenied': 'Leja e mikrofonit u refuzua. Lejo qasjen dhe provo përsëri.',
  'audioRecorder.pause': 'Pauzë',
  'audioRecorder.resume': 'Rezyme',
  'audioRecorder.stop': 'Ndalo',
  'audioRecorder.elapsed': 'Kaloi {{time}}',
  'audioRecorder.statusPaused': 'U ndalua',
  'audioRecorder.statusProcessed': 'Regjistruar',
  'audioRecorder.statusError': 'Gabim',
  'audioRecorder.statusIdle': 'Gati për të regjistruar',
  'audioRecorder.group': 'Regjistrues audio',
  'audioRecorder.record': 'Regjistro',
  'audioRecorder.statusRecording': 'Regjistrimi',
}
