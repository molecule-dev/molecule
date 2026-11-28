import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ro. */
export const ro: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauză',
  'video.play': 'Redați',
  'video.seek': 'Derulare',
  'video.mute': 'Dezactivare sunet',
  'video.unmute': 'Activare sunet',
  'video.fullscreen': 'Ecran complet',
  'video.captions': 'Subtitrări',
  'video.error.missingProvider':
    'Asociați un furnizor video în setupProviders() înainte de a randa VideoPlayer. Pentru Expo, utilizați @molecule/app-video-expo cu setProvider din @molecule/app-video.',
}
