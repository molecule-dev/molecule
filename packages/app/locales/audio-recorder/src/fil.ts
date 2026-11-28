import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for fil. */
export const fil: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'I-pause',
  'audioRecorder.resume': 'Ituloy',
  'audioRecorder.statusPaused': 'Naka-pause',
  'audioRecorder.unsupported': 'Hindi sinusuportahan ang pagre-record ng audio sa browser na ito',
  'audioRecorder.unsupportedDevice':
    'Hindi sinusuportahan ang pagre-record ng audio sa device na ito',
  'audioRecorder.missingProvider':
    'I-configure ang pagre-record ng audio sa setupProviders(). I-import provider mula sa {{bond}} at tawagin setProvider(provider) mula sa {{core}} sa setupProviders().',
  'audioRecorder.error': 'Nabigo ang pagre-record. Pakisubukang muli.',
  'audioRecorder.permissionDenied':
    'Tinanggihan ang pahintulot sa mikropono. Payagan ang pag-access at subukang muli.',
  'audioRecorder.stop': 'Huminto',
  'audioRecorder.elapsed': 'Lumipas na {{time}}',
  'audioRecorder.statusProcessed': 'Naitala',
  'audioRecorder.statusError': 'Mali',
  'audioRecorder.statusIdle': 'Handa nang i-record',
  'audioRecorder.group': 'Tagapagtala ng tunog',
  'audioRecorder.record': 'Itala',
  'audioRecorder.statusRecording': 'Pagre-record',
}
