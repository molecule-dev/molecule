import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for mn. */
export const mn: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Түр зогсоох',
  'video.play': 'Тоглох',
  'video.seek': 'Хайх',
  'video.mute': 'Дуугүй болгох',
  'video.unmute': 'Дуутай болгох',
  'video.fullscreen': 'Бүтэн дэлгэц',
  'video.captions': 'Дэд бичвэр',
  'video.error.missingProvider':
    'VideoPlayer-ийг дүрслэхээс өмнө setupProviders() функцэд видео үйлчилгээ үзүүлэгчийг холбоно уу. Expo-д @molecule/app-video багцын setProvider-тэй хамт @molecule/app-video-expo-г ашиглана уу.',
}
