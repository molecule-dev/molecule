import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ru. */
export const ru: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Пауза',
  'video.play': 'Играть',
  'video.seek': 'Перемотка',
  'video.mute': 'Выключить звук',
  'video.unmute': 'Включить звук',
  'video.fullscreen': 'Полный экран',
  'video.captions': 'Субтитры',
  'video.error.missingProvider':
    'Подключите видеопровайдер в setupProviders() перед отрисовкой VideoPlayer. Для Expo используйте @molecule/app-video-expo вместе с setProvider из @molecule/app-video.',
}
