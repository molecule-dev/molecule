import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for km. */
export const km: Partial<VideoPlayerTranslations> = {
  'video.pause': 'ផ្អាក',
  'video.play': 'លេង',
  'video.seek': 'ស្វែងរក',
  'video.mute': 'បិទសំឡេង',
  'video.unmute': 'បើកសំឡេង',
  'video.fullscreen': 'អេក្រង់ពេញ',
  'video.captions': 'ចំណងជើងរង',
  'video.error.missingProvider':
    'ភ្ជាប់អ្នកផ្តល់សេវាវីដេអូក្នុង setupProviders() មុននឹងបង្ហាញ VideoPlayer។ សម្រាប់ Expo សូមប្រើ @molecule/app-video-expo ជាមួយ setProvider ពី @molecule/app-video។',
}
