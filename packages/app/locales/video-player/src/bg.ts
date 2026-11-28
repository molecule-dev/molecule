import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for bg. */
export const bg: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Пауза',
  'video.play': 'Играй',
  'video.seek': 'Превъртане',
  'video.mute': 'Заглушаване',
  'video.unmute': 'Включване на звука',
  'video.fullscreen': 'Цял екран',
  'video.captions': 'Субтитри',
  'video.error.missingProvider':
    'Свържете доставчик на видео в setupProviders(), преди да изобразите VideoPlayer. За Expo използвайте @molecule/app-video-expo със setProvider от @molecule/app-video.',
}
