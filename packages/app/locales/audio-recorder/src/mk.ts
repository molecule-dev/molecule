import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for mk. */
export const mk: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Снимањето аудио не е поддржано во овој прелистувач',
  'audioRecorder.unsupportedDevice': 'Снимањето аудио не е поддржано на овој уред',
  'audioRecorder.missingProvider':
    'Конфигурирајте снимање аудио во setupProviders(). Увезете го provider од {{bond}} и повикајте го setProvider(provider) од {{core}} во setupProviders().',
  'audioRecorder.error': 'Снимањето не успеа. Обидете се повторно.',
  'audioRecorder.permissionDenied':
    'Дозволата за микрофон е одбиена. Дозволете пристап и обидете се повторно.',
  'audioRecorder.pause': 'Пауза',
  'audioRecorder.resume': 'Резиме',
  'audioRecorder.stop': 'Стоп',
  'audioRecorder.elapsed': 'Поминато {{time}}',
  'audioRecorder.statusPaused': 'Паузирано',
  'audioRecorder.statusProcessed': 'Снимено',
  'audioRecorder.statusError': 'Грешка',
  'audioRecorder.statusIdle': 'Подготвено за снимање',
  'audioRecorder.group': 'Аудио рекордер',
  'audioRecorder.record': 'Снимање',
  'audioRecorder.statusRecording': 'Снимање',
}
