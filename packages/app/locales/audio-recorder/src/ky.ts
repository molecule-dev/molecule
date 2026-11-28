import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ky. */
export const ky: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Бул браузерде аудио жаздыруу колдоого алынбайт',
  'audioRecorder.unsupportedDevice': 'Бул түзмөктө аудио жаздыруу колдоого алынбайт',
  'audioRecorder.missingProvider':
    'Аудио жаздырууну setupProviders() ичинде жөндөңүз. {{bond}} дарегинен provider импорттоп, setupProviders() ичинде {{core}} дарегинен setProvider(provider) функциясын чакырыңыз.',
  'audioRecorder.error': 'Жаздыруу ишке ашкан жок. Кайра аракет кылыңыз.',
  'audioRecorder.permissionDenied':
    'Микрофонго уруксат берилген жок. Кирүүгө уруксат берип, кайра аракет кылыңыз.',
  'audioRecorder.pause': 'Тыным',
  'audioRecorder.resume': 'Резюме',
  'audioRecorder.stop': 'Токтотуу',
  'audioRecorder.elapsed': 'Өтүп кеткен {{time}}',
  'audioRecorder.statusPaused': 'Тындырылды',
  'audioRecorder.statusProcessed': 'Жаздырылган',
  'audioRecorder.statusError': 'Ката',
  'audioRecorder.statusIdle': 'Жаздырууга даяр',
  'audioRecorder.group': 'Аудио жазгыч',
  'audioRecorder.record': 'Жазуу',
  'audioRecorder.statusRecording': 'Жаздыруу',
}
