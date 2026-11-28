import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for is. */
export const is: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Hljóðupptaka er ekki studd í þessum vafra',
  'audioRecorder.unsupportedDevice': 'Hljóðupptaka er ekki studd á þessu tæki',
  'audioRecorder.missingProvider':
    'Stilltu hljóðupptöku í setupProviders(). Flyttu inn provider frá {{bond}} og kallaðu á setProvider(provider) frá {{core}} í setupProviders().',
  'audioRecorder.error': 'Upptaka mistókst. Reyndu aftur.',
  'audioRecorder.permissionDenied': 'Aðgangur að hljóðnema hafnað. Leyfðu aðgang og reyndu aftur.',
  'audioRecorder.pause': 'Gera hlé',
  'audioRecorder.resume': 'Ferilskrá',
  'audioRecorder.stop': 'Stöðva',
  'audioRecorder.elapsed': 'Liðinn {{time}}',
  'audioRecorder.statusPaused': 'Hlé gert',
  'audioRecorder.statusProcessed': 'Upptekið',
  'audioRecorder.statusError': 'Villa',
  'audioRecorder.statusIdle': 'Tilbúinn til upptöku',
  'audioRecorder.group': 'Hljóðupptökutæki',
  'audioRecorder.record': 'Upptaka',
  'audioRecorder.statusRecording': 'Upptaka',
}
