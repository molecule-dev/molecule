import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ro. */
export const ro: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pauză',
  'audioRecorder.resume': 'Reia',
  'audioRecorder.statusPaused': 'În pauză',
  'audioRecorder.unsupported': 'Înregistrarea audio nu este acceptată în acest browser',
  'audioRecorder.unsupportedDevice': 'Înregistrarea audio nu este acceptată pe acest dispozitiv',
  'audioRecorder.missingProvider':
    'Configurați înregistrarea audio în setupProviders(). Importați provider din {{bond}} și apelați setProvider(provider) din {{core}} în setupProviders().',
  'audioRecorder.error': 'Înregistrarea a eșuat. Vă rugăm să încercați din nou.',
  'audioRecorder.permissionDenied':
    'Permisiunea de acces la microfon este refuzată. Permiteți accesul și încercați din nou.',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Trecut {{time}}',
  'audioRecorder.statusProcessed': 'Înregistrat',
  'audioRecorder.statusError': 'Eroare',
  'audioRecorder.statusIdle': 'Gata de înregistrare',
  'audioRecorder.group': 'Înregistrator audio',
  'audioRecorder.record': 'Înregistra',
  'audioRecorder.statusRecording': 'Înregistrare',
}
