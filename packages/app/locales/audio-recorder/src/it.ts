import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for it. */
export const it: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pausa',
  'audioRecorder.resume': 'Riprendi',
  'audioRecorder.statusPaused': 'In pausa',
  'audioRecorder.unsupported': 'La registrazione audio non è supportata in questo browser.',
  'audioRecorder.unsupportedDevice':
    'La registrazione audio non è supportata su questo dispositivo.',
  'audioRecorder.missingProvider':
    'Configura la registrazione audio in setupProviders(). Importa provider da {{bond}} e chiama setProvider(provider) da {{core}} in setupProviders().',
  'audioRecorder.error': 'Registrazione non riuscita. Riprova.',
  'audioRecorder.permissionDenied': "Accesso al microfono negato. Consenti l'accesso e riprova.",
  'audioRecorder.stop': 'Fermare',
  'audioRecorder.elapsed': 'Tempo trascorso {{time}}',
  'audioRecorder.statusProcessed': 'Registrato',
  'audioRecorder.statusError': 'Errore',
  'audioRecorder.statusIdle': 'Pronto per la registrazione',
  'audioRecorder.group': 'Registratore audio',
  'audioRecorder.record': 'Documentazione',
  'audioRecorder.statusRecording': 'Registrazione',
}
