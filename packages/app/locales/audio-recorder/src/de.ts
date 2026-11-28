import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for de. */
export const de: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pausieren',
  'audioRecorder.resume': 'Fortsetzen',
  'audioRecorder.statusPaused': 'Pausiert',
  'audioRecorder.unsupported': 'Die Audioaufnahme wird von diesem Browser nicht unterstützt.',
  'audioRecorder.unsupportedDevice': 'Die Audioaufnahme wird auf diesem Gerät nicht unterstützt.',
  'audioRecorder.missingProvider':
    'Richten Sie die Audioaufnahme in setupProviders() ein. Importieren Sie provider aus {{bond}} und rufen Sie setProvider(provider) aus {{core}} in setupProviders() auf.',
  'audioRecorder.error': 'Die Aufnahme ist fehlgeschlagen. Bitte versuchen Sie es erneut.',
  'audioRecorder.permissionDenied':
    'Mikrofonzugriff verweigert. Erlauben Sie den Zugriff und versuchen Sie es erneut.',
  'audioRecorder.stop': 'Stoppen',
  'audioRecorder.elapsed': 'Vergangen {{time}}',
  'audioRecorder.statusProcessed': 'Aufgezeichnet',
  'audioRecorder.statusError': 'Fehler',
  'audioRecorder.statusIdle': 'Bereit zur Aufnahme',
  'audioRecorder.group': 'Audiorecorder',
  'audioRecorder.record': 'Aufzeichnen',
  'audioRecorder.statusRecording': 'Aufnahme',
}
