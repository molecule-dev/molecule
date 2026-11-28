import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for nl. */
export const nl: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pauzeren',
  'audioRecorder.resume': 'Hervatten',
  'audioRecorder.statusPaused': 'Gepauzeerd',
  'audioRecorder.unsupported': 'Audio-opname wordt niet ondersteund in deze browser.',
  'audioRecorder.unsupportedDevice': 'Audio-opname wordt op dit apparaat niet ondersteund.',
  'audioRecorder.missingProvider':
    'Configureer audio-opname in setupProviders(). Importeer provider uit {{bond}} en roep setProvider(provider) aan vanuit {{core}} in setupProviders().',
  'audioRecorder.error': 'Opname mislukt. Probeer het opnieuw.',
  'audioRecorder.permissionDenied':
    'Toegang tot de microfoon geweigerd. Geef toestemming en probeer het opnieuw.',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Verstreken {{time}}',
  'audioRecorder.statusProcessed': 'Opgenomen',
  'audioRecorder.statusError': 'Fout',
  'audioRecorder.statusIdle': 'Klaar om op te nemen',
  'audioRecorder.group': 'Audio-recorder',
  'audioRecorder.record': 'Dossier',
  'audioRecorder.statusRecording': 'Opname',
}
