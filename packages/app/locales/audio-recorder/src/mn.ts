import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for mn. */
export const mn: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Энэ хөтөч дээр аудио бичлэгийг дэмжихгүй байна',
  'audioRecorder.unsupportedDevice': 'Энэ төхөөрөмж дээр аудио бичлэгийг дэмжихгүй байна',
  'audioRecorder.missingProvider':
    'Аудио бичлэгийг setupProviders() дотор тохируулна уу. {{bond}}-с provider импортлоод setupProviders() дотор {{core}}-с setProvider(provider)-г дуудна уу.',
  'audioRecorder.error': 'Бичлэг амжилтгүй боллоо. Дахин оролдоно уу.',
  'audioRecorder.permissionDenied':
    'Микрофоны зөвшөөрөл олгохоос татгалзсан. Хандалтыг зөвшөөрөөд дахин оролдоно уу.',
  'audioRecorder.pause': 'Түр зогсоох',
  'audioRecorder.resume': 'Анкет',
  'audioRecorder.stop': 'Зогсоох',
  'audioRecorder.elapsed': 'Хугацаа дууссан {{time}}',
  'audioRecorder.statusPaused': 'Түр зогссон',
  'audioRecorder.statusProcessed': 'Бичлэг хийгдсэн',
  'audioRecorder.statusError': 'Алдаа',
  'audioRecorder.statusIdle': 'Бичлэг хийхэд бэлэн',
  'audioRecorder.group': 'Аудио бичигч',
  'audioRecorder.record': 'Бичлэг',
  'audioRecorder.statusRecording': 'Бичлэг',
}
