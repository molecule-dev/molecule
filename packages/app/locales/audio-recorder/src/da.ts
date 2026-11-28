import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for da. */
export const da: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Sæt på pause',
  'audioRecorder.resume': 'Genoptag',
  'audioRecorder.statusPaused': 'Sat på pause',
  'audioRecorder.unsupported': 'Lydoptagelse understøttes ikke i denne browser',
  'audioRecorder.unsupportedDevice': 'Lydoptagelse understøttes ikke på denne enhed',
  'audioRecorder.missingProvider':
    'Konfigurer lydoptagelse i setupProviders(). Importer provider fra {{bond}} og kald setProvider(provider) fra {{core}} i setupProviders().',
  'audioRecorder.error': 'Optagelsen mislykkedes. Prøv igen.',
  'audioRecorder.permissionDenied': 'Mikrofontilladelse nægtet. Tillad adgang, og prøv igen.',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Forløbet {{time}}',
  'audioRecorder.statusProcessed': 'Optaget',
  'audioRecorder.statusError': 'Fejl',
  'audioRecorder.statusIdle': 'Klar til optagelse',
  'audioRecorder.group': 'Lydoptager',
  'audioRecorder.record': 'Optage',
  'audioRecorder.statusRecording': 'Indspilning',
}
