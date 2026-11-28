import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ur. */
export const ur: Partial<VideoPlayerTranslations> = {
  'video.pause': 'توقف',
  'video.play': 'کھیلیں',
  'video.seek': 'تلاش',
  'video.mute': 'خاموش',
  'video.unmute': 'آواز',
  'video.fullscreen': 'مکمل اسکرین',
  'video.captions': 'ذیلی عنوانات',
  'video.error.missingProvider':
    'VideoPlayer کو رینڈر کرنے سے پہلے setupProviders() میں ویڈیو فراہم کنندہ کو جوڑیں۔ Expo کے لیے @molecule/app-video کے setProvider کے ساتھ @molecule/app-video-expo استعمال کریں۔',
}
