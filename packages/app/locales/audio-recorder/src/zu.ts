import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for zu. */
export const zu: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Ukuqoshwa komsindo akusekelwe kulesi siphequluli',
  'audioRecorder.unsupportedDevice': 'Ukuqoshwa komsindo akusekelwe kule divayisi',
  'audioRecorder.missingProvider':
    'Lungiselela ukuqoshwa komsindo ku-setupProviders(). Ngenisa provider kusuka ku {{bond}} bese ushayela setProvider(provider) kusuka ku {{core}} ku setupProviders().',
  'audioRecorder.error': 'Ukurekhoda kwehlulekile. Sicela uzame futhi.',
  'audioRecorder.permissionDenied':
    'Imvume yemakrofoni yenqatshiwe. Vumela ukufinyelela bese uzama futhi.',
  'audioRecorder.pause': 'Misa isikhashana',
  'audioRecorder.resume': 'Qalisa kabusha',
  'audioRecorder.stop': 'Ima',
  'audioRecorder.elapsed': 'Kudlulile {{time}}',
  'audioRecorder.statusPaused': 'Kumiswe isikhashana',
  'audioRecorder.statusProcessed': 'Kuqoshiwe',
  'audioRecorder.statusError': 'Iphutha',
  'audioRecorder.statusIdle': 'Ilungele ukurekhoda',
  'audioRecorder.group': 'Irekhoda yomsindo',
  'audioRecorder.record': 'Irekhodi',
  'audioRecorder.statusRecording': 'Ukurekhoda',
}
