import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ha. */
export const ha: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Dakatar da',
  'video.play': 'Yi wasa',
  'video.seek': 'Nemi',
  'video.mute': 'Kashe sauti',
  'video.unmute': 'Kunna sauti',
  'video.fullscreen': 'Cikakkar allo',
  'video.captions': 'Rubutun magana',
  'video.error.missingProvider':
    'Haɗa mai samar da bidiyo a cikin setupProviders() kafin a nuna VideoPlayer. Ga Expo, yi amfani da @molecule/app-video-expo tare da setProvider daga @molecule/app-video.',
}
