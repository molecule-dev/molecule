import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for mk. */
export const mk: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Пауза',
  'video.play': 'Играј',
  'video.seek': 'Премотување',
  'video.mute': 'Исклучи звук',
  'video.unmute': 'Вклучи звук',
  'video.fullscreen': 'Цел екран',
  'video.captions': 'Титлови',
  'video.error.missingProvider':
    'Поврзете видео провајдер во setupProviders() пред да го прикажете VideoPlayer. За Expo, користете @molecule/app-video-expo со setProvider од @molecule/app-video.',
}
