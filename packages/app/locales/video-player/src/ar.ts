import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ar. */
export const ar: Partial<VideoPlayerTranslations> = {
  'video.pause': 'إيقاف مؤقت',
  'video.play': 'تشغيل',
  'video.seek': 'تمرير',
  'video.mute': 'كتم الصوت',
  'video.unmute': 'إلغاء كتم الصوت',
  'video.fullscreen': 'ملء الشاشة',
  'video.captions': 'الترجمة والشرح',
  'video.error.missingProvider':
    'اربط مزوّد فيديو في setupProviders() قبل عرض VideoPlayer. في Expo، استخدم @molecule/app-video-expo مع setProvider من @molecule/app-video.',
}
