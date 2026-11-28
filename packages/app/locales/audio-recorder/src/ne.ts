import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ne. */
export const ne: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'यस ब्राउजरमा अडियो रेकर्डिङ समर्थित छैन।',
  'audioRecorder.unsupportedDevice': 'यस उपकरणमा अडियो रेकर्डिङ समर्थित छैन।',
  'audioRecorder.missingProvider':
    'setupProviders() मा अडियो रेकर्डिङ कन्फिगर गर्नुहोस्। {{bond}} बाट provider आयात गर्नुहोस् र setupProviders() मा {{core}} बाट setProvider(provider) लाई कल गर्नुहोस्।',
  'audioRecorder.error': 'रेकर्डिङ असफल भयो। कृपया फेरि प्रयास गर्नुहोस्।',
  'audioRecorder.permissionDenied':
    'माइक्रोफोन अनुमति अस्वीकार गरियो। पहुँच दिनुहोस् र फेरि प्रयास गर्नुहोस्।',
  'audioRecorder.pause': 'पज गर्नुहोस्',
  'audioRecorder.resume': 'पुनःसुरु गर्नुहोस्',
  'audioRecorder.stop': 'रोक्नुहोस्',
  'audioRecorder.elapsed': 'बितेको {{time}}',
  'audioRecorder.statusPaused': 'पज गरियो',
  'audioRecorder.statusProcessed': 'रेकर्ड गरियो',
  'audioRecorder.statusError': 'त्रुटि',
  'audioRecorder.statusIdle': 'रेकर्ड गर्न तयार छ',
  'audioRecorder.group': 'अडियो रेकर्डर',
  'audioRecorder.record': 'रेकर्ड',
  'audioRecorder.statusRecording': 'रेकर्डिङ',
}
