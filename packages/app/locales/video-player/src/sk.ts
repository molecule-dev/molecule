import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for sk. */
export const sk: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pozastaviť',
  'video.play': 'Hrať',
  'video.seek': 'Pretočiť',
  'video.mute': 'Stlmiť',
  'video.unmute': 'Zrušiť stlmenie',
  'video.fullscreen': 'Celá obrazovka',
  'video.captions': 'Titulky',
  'video.error.missingProvider':
    'Pred vykreslením VideoPlayer pripojte poskytovateľa videa v setupProviders(). Pre Expo použite @molecule/app-video-expo so setProvider z @molecule/app-video.',
}
