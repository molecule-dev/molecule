import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for fr. */
export const fr: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Mettre en pause',
  'audioRecorder.resume': 'Reprendre',
  'audioRecorder.statusPaused': 'En pause',
  'audioRecorder.unsupported': "L'enregistrement audio n'est pas pris en charge par ce navigateur.",
  'audioRecorder.unsupportedDevice':
    "L'enregistrement audio n'est pas pris en charge sur cet appareil.",
  'audioRecorder.missingProvider':
    "Configurez l'enregistrement audio dans setupProviders(). Importez provider depuis {{bond}} et appelez setProvider(provider) depuis {{core}} dans setupProviders().",
  'audioRecorder.error': "L'enregistrement a échoué. Veuillez réessayer.",
  'audioRecorder.permissionDenied':
    "Autorisation d'accès au microphone refusée. Veuillez autoriser l'accès et réessayer.",
  'audioRecorder.stop': 'Arrêt',
  'audioRecorder.elapsed': 'Échéance {{time}}',
  'audioRecorder.statusProcessed': 'Enregistré',
  'audioRecorder.statusError': 'Erreur',
  'audioRecorder.statusIdle': 'Prêt à enregistrer',
  'audioRecorder.group': 'Enregistreur audio',
  'audioRecorder.record': 'Enregistrer',
  'audioRecorder.statusRecording': 'Enregistrement',
}
