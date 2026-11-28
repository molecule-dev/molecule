import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ru. */
export const ru: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Запись звука в этом браузере не поддерживается.',
  'audioRecorder.unsupportedDevice': 'Запись звука на этом устройстве не поддерживается.',
  'audioRecorder.missingProvider':
    'Настройте запись звука в setupProviders(). Импортируйте provider из {{bond}} и вызовите setProvider(provider) из {{core}} в setupProviders().',
  'audioRecorder.error': 'Запись не удалась. Пожалуйста, попробуйте еще раз.',
  'audioRecorder.permissionDenied':
    'Доступ к микрофону запрещен. Предоставьте доступ и попробуйте снова.',
  'audioRecorder.pause': 'Пауза',
  'audioRecorder.resume': 'Резюме',
  'audioRecorder.stop': 'Останавливаться',
  'audioRecorder.elapsed': 'Прошло {{time}}',
  'audioRecorder.statusPaused': 'Приостановлено',
  'audioRecorder.statusProcessed': 'Записано',
  'audioRecorder.statusError': 'Ошибка',
  'audioRecorder.statusIdle': 'Готов к записи',
  'audioRecorder.group': 'Аудиозапись',
  'audioRecorder.record': 'Записывать',
  'audioRecorder.statusRecording': 'Запись',
}
