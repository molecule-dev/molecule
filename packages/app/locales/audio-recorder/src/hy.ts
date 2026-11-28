import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for hy. */
export const hy: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Աուդիո ձայնագրությունը չի աջակցվում այս դիտարկիչում',
  'audioRecorder.unsupportedDevice': 'Այս սարքը չի աջակցում աուդիո ձայնագրությանը',
  'audioRecorder.missingProvider':
    'Կարգավորեք աուդիո ձայնագրությունը setupProviders()-ում։ Ներմուծեք provider {{bond}}-ից և կանչեք setProvider(provider)-ը {{core}}-ից setupProviders()-ում։',
  'audioRecorder.error': 'Ձայնագրումը ձախողվեց։ Խնդրում ենք կրկին փորձել։',
  'audioRecorder.permissionDenied':
    'Միկրոֆոնի թույլտվությունը մերժված է։ Թույլատրեք մուտքը և փորձեք կրկին։',
  'audioRecorder.pause': 'Դադար',
  'audioRecorder.resume': 'Ռեզյումե',
  'audioRecorder.stop': 'Կանգ առեք',
  'audioRecorder.elapsed': 'Անցած {{time}}',
  'audioRecorder.statusPaused': 'Դադարեցված է',
  'audioRecorder.statusProcessed': 'Ձայնագրված է',
  'audioRecorder.statusError': 'Սխալ',
  'audioRecorder.statusIdle': 'Պատրաստ է ձայնագրման',
  'audioRecorder.group': 'Աուդիո ձայնագրիչ',
  'audioRecorder.record': 'Ձայնագրություն',
  'audioRecorder.statusRecording': 'Ձայնագրություն',
}
