import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for mr. */
export const mr: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'या ब्राउझरमध्ये ऑडिओ रेकॉर्डिंग समर्थित नाही.',
  'audioRecorder.unsupportedDevice': 'या उपकरणावर ऑडिओ रेकॉर्डिंग समर्थित नाही.',
  'audioRecorder.missingProvider':
    'setupProviders() मध्ये ऑडिओ रेकॉर्डिंग कॉन्फिगर करा. {{bond}} मधून provider आयात करा आणि setupProviders() मध्ये {{core}} मधून setProvider(provider) ला कॉल करा.',
  'audioRecorder.error': 'रेकॉर्डिंग अयशस्वी झाले. कृपया पुन्हा प्रयत्न करा.',
  'audioRecorder.permissionDenied':
    'मायक्रोफोनची परवानगी नाकारली आहे. परवानगी देऊन पुन्हा प्रयत्न करा.',
  'audioRecorder.pause': 'थांबा',
  'audioRecorder.resume': 'सारांश',
  'audioRecorder.stop': 'थांबा',
  'audioRecorder.elapsed': 'गेलेला वेळ {{time}}',
  'audioRecorder.statusPaused': 'थांबवले',
  'audioRecorder.statusProcessed': 'रेकॉर्ड केले',
  'audioRecorder.statusError': 'त्रुटी',
  'audioRecorder.statusIdle': 'रेकॉर्ड करण्यासाठी तयार',
  'audioRecorder.group': 'ऑडिओ रेकॉर्डर',
  'audioRecorder.record': 'रेकॉर्ड',
  'audioRecorder.statusRecording': 'रेकॉर्डिंग',
}
