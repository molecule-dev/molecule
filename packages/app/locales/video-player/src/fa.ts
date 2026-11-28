import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for fa. */
export const fa: Partial<VideoPlayerTranslations> = {
  'video.pause': 'مکث',
  'video.play': 'بازی',
  'video.seek': 'جستجو',
  'video.mute': 'بی‌صدا',
  'video.unmute': 'با صدا',
  'video.fullscreen': 'تمام‌صفحه',
  'video.captions': 'زیرنویس',
  'video.error.missingProvider':
    'پیش از رندر کردن VideoPlayer، یک ارائه‌دهندهٔ ویدیو را در setupProviders() پیوند دهید. برای Expo، از @molecule/app-video-expo به همراه setProvider از @molecule/app-video استفاده کنید.',
}
