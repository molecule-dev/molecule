import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for cs. */
export const cs: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pozastavit',
  'video.play': 'Přehrát',
  'video.seek': 'Přetočit',
  'video.mute': 'Ztlumit',
  'video.unmute': 'Zrušit ztlumení',
  'video.fullscreen': 'Celá obrazovka',
  'video.captions': 'Titulky',
  'video.error.missingProvider':
    'Před vykreslením VideoPlayer připojte poskytovatele videa v setupProviders(). Pro Expo použijte @molecule/app-video-expo se setProvider z @molecule/app-video.',
}
