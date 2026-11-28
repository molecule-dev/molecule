import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for nb. */
export const nb: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Sett på pause',
  'audioRecorder.resume': 'Gjenoppta',
  'audioRecorder.statusPaused': 'Pauset',
  'audioRecorder.unsupported': 'Lydopptak støttes ikke i denne nettleseren',
  'audioRecorder.unsupportedDevice': 'Lydopptak støttes ikke på denne enheten',
  'audioRecorder.missingProvider':
    'Konfigurer lydopptak i setupProviders(). Importer provider fra {{bond}} og kall setProvider(provider) fra {{core}} i setupProviders().',
  'audioRecorder.error': 'Opptaket mislyktes. Prøv på nytt.',
  'audioRecorder.permissionDenied': 'Mikrofontillatelse nektet. Gi tilgang og prøv på nytt.',
  'audioRecorder.stop': 'Stoppe',
  'audioRecorder.elapsed': 'Utløpt {{time}}',
  'audioRecorder.statusProcessed': 'Innspilt',
  'audioRecorder.statusError': 'Feil',
  'audioRecorder.statusIdle': 'Klar til opptak',
  'audioRecorder.group': 'Lydopptaker',
  'audioRecorder.record': 'Rekord',
  'audioRecorder.statusRecording': 'Innspilling',
}
