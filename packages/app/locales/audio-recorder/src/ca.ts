import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ca. */
export const ca: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': "Aquest navegador no admet l'enregistrament d'àudio",
  'audioRecorder.unsupportedDevice': "Aquest dispositiu no admet l'enregistrament d'àudio",
  'audioRecorder.missingProvider':
    "Configureu l'enregistrament d'àudio a setupProviders(). Importeu provider des de {{bond}} i crideu setProvider(provider) des de {{core}} a setupProviders().",
  'audioRecorder.error': "L'enregistrament ha fallat. Torna-ho a intentar.",
  'audioRecorder.permissionDenied':
    "Permís de micròfon denegat. Permet l'accés i torna-ho a provar.",
  'audioRecorder.pause': 'Pausa',
  'audioRecorder.resume': 'Currículum vitae',
  'audioRecorder.stop': 'Atura',
  'audioRecorder.elapsed': 'Transcorregut {{time}}',
  'audioRecorder.statusPaused': 'En pausa',
  'audioRecorder.statusProcessed': 'Enregistrat',
  'audioRecorder.statusError': 'Error',
  'audioRecorder.statusIdle': 'Llest per gravar',
  'audioRecorder.group': "Gravadora d'àudio",
  'audioRecorder.record': 'Registre',
  'audioRecorder.statusRecording': 'Enregistrament',
}
