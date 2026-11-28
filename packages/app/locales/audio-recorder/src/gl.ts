import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for gl. */
export const gl: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'A gravación de audio non é compatible con este navegador',
  'audioRecorder.unsupportedDevice': 'A gravación de audio non é compatible con este dispositivo',
  'audioRecorder.missingProvider':
    'Configura a gravación de audio en setupProviders(). Importa provider desde {{bond}} e chama setProvider(provider) desde {{core}} en setupProviders().',
  'audioRecorder.error': 'Fallou a gravación. Téntao de novo.',
  'audioRecorder.permissionDenied':
    'Permiso de micrófono denegado. Permite o acceso e téntao de novo.',
  'audioRecorder.pause': 'Pausa',
  'audioRecorder.resume': 'Currículo',
  'audioRecorder.stop': 'Parar',
  'audioRecorder.elapsed': 'Transcorrido {{time}}',
  'audioRecorder.statusPaused': 'En pausa',
  'audioRecorder.statusProcessed': 'Gravado',
  'audioRecorder.statusError': 'Erro',
  'audioRecorder.statusIdle': 'Listo para gravar',
  'audioRecorder.group': 'Gravador de son',
  'audioRecorder.record': 'Rexistro',
  'audioRecorder.statusRecording': 'Gravación',
}
