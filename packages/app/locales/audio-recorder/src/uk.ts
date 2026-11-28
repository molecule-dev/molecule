import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for uk. */
export const uk: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Пауза',
  'audioRecorder.resume': 'Відновити',
  'audioRecorder.statusPaused': 'Призупинено',
  'audioRecorder.unsupported': 'Запис аудіо не підтримується в цьому браузері',
  'audioRecorder.unsupportedDevice': 'Запис аудіо не підтримується на цьому пристрої',
  'audioRecorder.missingProvider':
    'Налаштуйте запис аудіо в setupProviders(). Імпортуйте provider з {{bond}} та викличте setProvider(provider) з {{core}} у setupProviders().',
  'audioRecorder.error': 'Запис не вдалося. Спробуйте ще раз.',
  'audioRecorder.permissionDenied':
    'Доступ до мікрофона відхилено. Надайте доступ і спробуйте ще раз.',
  'audioRecorder.stop': 'СТІЙ',
  'audioRecorder.elapsed': 'Минуло {{time}}',
  'audioRecorder.statusProcessed': 'Записано',
  'audioRecorder.statusError': 'Помилка',
  'audioRecorder.statusIdle': 'Готовий до запису',
  'audioRecorder.group': 'Аудіодиктофон',
  'audioRecorder.record': 'Запис',
  'audioRecorder.statusRecording': 'Запис',
}
