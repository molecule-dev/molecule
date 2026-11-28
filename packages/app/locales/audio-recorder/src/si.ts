import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for si. */
export const si: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'මෙම බ්‍රව්සරයේ ශ්‍රව්‍ය පටිගත කිරීම සහාය නොදක්වයි.',
  'audioRecorder.unsupportedDevice': 'මෙම උපාංගය ශ්‍රව්‍ය පටිගත කිරීමට සහාය නොදක්වයි.',
  'audioRecorder.missingProvider':
    'setupProviders() තුළ ශ්‍රව්‍ය පටිගත කිරීම වින්‍යාස කරන්න. {{bond}} වෙතින් provider ආයාත කර setupProviders() හි {{core}} වෙතින් setProvider(provider) අමතන්න.',
  'audioRecorder.error': 'පටිගත කිරීම අසාර්ථක විය. කරුණාකර නැවත උත්සාහ කරන්න.',
  'audioRecorder.permissionDenied':
    'මයික්‍රෆෝන අවසරය ප්‍රතික්ෂේප කරන ලදී. ප්‍රවේශය ඉඩ දී නැවත උත්සාහ කරන්න.',
  'audioRecorder.pause': 'විරාමය',
  'audioRecorder.resume': 'අරඹන්න',
  'audioRecorder.stop': 'නවත්වන්න',
  'audioRecorder.elapsed': 'ගතවී ඇත {{time}}',
  'audioRecorder.statusPaused': 'විරාම කරන ලදී',
  'audioRecorder.statusProcessed': 'පටිගත කරන ලදී',
  'audioRecorder.statusError': 'දෝෂය',
  'audioRecorder.statusIdle': 'පටිගත කිරීමට සූදානම්',
  'audioRecorder.group': 'ශ්‍රව්‍ය පටිගත කරන්නා',
  'audioRecorder.record': 'වාර්තාව',
  'audioRecorder.statusRecording': 'පටිගත කිරීම',
}
