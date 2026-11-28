import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for he. */
export const he: Partial<VideoPlayerTranslations> = {
  'video.pause': 'הַפסָקָה',
  'video.play': 'לְשַׂחֵק',
  'video.seek': 'חיפוש',
  'video.mute': 'השתק',
  'video.unmute': 'בטל השתקה',
  'video.fullscreen': 'מסך מלא',
  'video.captions': 'כתוביות',
  'video.error.missingProvider':
    'יש לחבר ספק וידאו ב-setupProviders() לפני הרינדור של VideoPlayer. ב-Expo יש להשתמש ב-@molecule/app-video-expo עם setProvider מתוך @molecule/app-video.',
}
