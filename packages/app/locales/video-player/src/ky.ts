import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ky. */
export const ky: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Тыным',
  'video.play': 'Ойнотуу',
  'video.seek': 'Издөө',
  'video.mute': 'Үндү өчүрүү',
  'video.unmute': 'Үндү күйгүзүү',
  'video.fullscreen': 'Толук экран',
  'video.captions': 'Субтитрлер',
  'video.error.missingProvider':
    'VideoPlayer компонентин көрсөтүүдөн мурун setupProviders() функциясында видео провайдерди байланыштырыңыз. Expo үчүн @molecule/app-video-expo пакетин @molecule/app-video пакетиндеги setProvider менен колдонуңуз.',
}
