import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ne. */
export const ne: Partial<VideoPlayerTranslations> = {
  'video.pause': 'पज गर्नुहोस्',
  'video.play': 'खेल्नुहोस्',
  'video.seek': 'खोज्नुहोस्',
  'video.mute': 'म्युट गर्नुहोस्',
  'video.unmute': 'अनम्युट गर्नुहोस्',
  'video.fullscreen': 'पूर्ण स्क्रिन',
  'video.captions': 'उपशीर्षक',
  'video.error.missingProvider':
    'VideoPlayer रेन्डर गर्नुअघि setupProviders() मा भिडियो प्रदायक जोड्नुहोस्। Expo का लागि @molecule/app-video को setProvider सँग @molecule/app-video-expo प्रयोग गर्नुहोस्।',
}
