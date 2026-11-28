import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for be. */
export const be: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Запіс аўдыё не падтрымліваецца ў гэтым браўзеры',
  'audioRecorder.unsupportedDevice': 'Запіс аўдыё не падтрымліваецца на гэтай прыладзе',
  'audioRecorder.missingProvider':
    'Наладзьце запіс аўдыё ў setupProviders(). Імпартуйце provider з {{bond}} і выклічце setProvider(provider) з {{core}} у setupProviders().',
  'audioRecorder.error': 'Запіс не атрымаўся. Паўтарыце спробу.',
  'audioRecorder.permissionDenied':
    'Доступ да мікрафона забаронены. Дайце доступ і паўтарыце спробу.',
  'audioRecorder.pause': 'Паўза',
  'audioRecorder.resume': 'Рэзюмэ',
  'audioRecorder.stop': 'Спыніцца',
  'audioRecorder.elapsed': 'Прайшло {{time}}',
  'audioRecorder.statusPaused': 'Прыпынена',
  'audioRecorder.statusProcessed': 'Запісана',
  'audioRecorder.statusError': 'Памылка',
  'audioRecorder.statusIdle': 'Гатовы да запісу',
  'audioRecorder.group': 'Аўдыёдыктафон',
  'audioRecorder.record': 'Запіс',
  'audioRecorder.statusRecording': 'Запіс',
}
