import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for hu. */
export const hu: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Szünet',
  'video.play': 'Lejátszás',
  'video.seek': 'Tekerés',
  'video.mute': 'Némítás',
  'video.unmute': 'Némítás feloldása',
  'video.fullscreen': 'Teljes képernyő',
  'video.captions': 'Feliratok',
  'video.error.missingProvider':
    'A VideoPlayer megjelenítése előtt kapcsolj egy videószolgáltatót a setupProviders() függvényben. Expo esetén használd a @molecule/app-video-expo csomagot a @molecule/app-video csomag setProvider függvényével.',
}
