import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for sr. */
export const sr: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Снимање звука није подржано у овом прегледачу',
  'audioRecorder.unsupportedDevice': 'Снимање звука није подржано на овом уређају',
  'audioRecorder.missingProvider':
    'Подесите снимање звука у setupProviders(). Увезите provider из {{bond}} и позовите setProvider(provider) из {{core}} у setupProviders().',
  'audioRecorder.error': 'Снимање није успело. Молимо покушајте поново.',
  'audioRecorder.permissionDenied':
    'Дозвола за микрофон је одбијена. Дозволите приступ и покушајте поново.',
  'audioRecorder.pause': 'Пауза',
  'audioRecorder.resume': 'Резиме',
  'audioRecorder.stop': 'Заустави',
  'audioRecorder.elapsed': 'Протекло {{time}}',
  'audioRecorder.statusPaused': 'Паузирано',
  'audioRecorder.statusProcessed': 'Снимљено',
  'audioRecorder.statusError': 'Грешка',
  'audioRecorder.statusIdle': 'Спремно за снимање',
  'audioRecorder.group': 'Снимач звука',
  'audioRecorder.record': 'Запис',
  'audioRecorder.statusRecording': 'Снимање',
}
