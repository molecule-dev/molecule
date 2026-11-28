import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for kk. */
export const kk: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Кідірту',
  'video.play': 'Ойнату',
  'video.seek': 'Іздеу',
  'video.mute': 'Дыбысты өшіру',
  'video.unmute': 'Дыбысты қосу',
  'video.fullscreen': 'Толық экран',
  'video.captions': 'Субтитрлер',
  'video.error.missingProvider':
    'VideoPlayer компонентін көрсетпес бұрын setupProviders() функциясында бейне провайдерін байланыстырыңыз. Expo үшін @molecule/app-video-expo пакетін @molecule/app-video пакетіндегі setProvider функциясымен бірге қолданыңыз.',
}
