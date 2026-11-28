import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for uk. */
export const uk: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Пауза',
  'video.play': 'Відтворити',
  'video.seek': 'Перемотування',
  'video.mute': 'Вимкнути звук',
  'video.unmute': 'Увімкнути звук',
  'video.fullscreen': 'Повний екран',
  'video.captions': 'Субтитри',
  'video.error.missingProvider':
    'Підʼєднайте постачальника відео в setupProviders() перед відображенням VideoPlayer. Для Expo використовуйте @molecule/app-video-expo разом із setProvider з @molecule/app-video.',
}
