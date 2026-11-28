import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for hi. */
export const hi: Partial<VideoPlayerTranslations> = {
  'video.pause': 'रोकें',
  'video.play': 'चलाएँ',
  'video.seek': 'समय बदलें',
  'video.mute': 'म्यूट करें',
  'video.unmute': 'अनम्यूट करें',
  'video.fullscreen': 'पूर्ण स्क्रीन',
  'video.captions': 'उपशीर्षक',
  'video.error.missingProvider':
    'VideoPlayer रेंडर करने से पहले setupProviders() में वीडियो प्रदाता जोड़ें। Expo के लिए @molecule/app-video से setProvider के साथ @molecule/app-video-expo का इस्तेमाल करें।',
}
