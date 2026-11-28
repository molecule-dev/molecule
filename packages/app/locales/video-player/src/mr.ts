import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for mr. */
export const mr: Partial<VideoPlayerTranslations> = {
  'video.pause': 'थांबा',
  'video.play': 'खेळा',
  'video.seek': 'शोधा',
  'video.mute': 'म्यूट करा',
  'video.unmute': 'अनम्यूट करा',
  'video.fullscreen': 'पूर्ण स्क्रीन',
  'video.captions': 'उपशीर्षके',
  'video.error.missingProvider':
    'VideoPlayer रेंडर करण्यापूर्वी setupProviders() मध्ये व्हिडिओ प्रदाता जोडा. Expo साठी @molecule/app-video मधील setProvider सोबत @molecule/app-video-expo वापरा.',
}
