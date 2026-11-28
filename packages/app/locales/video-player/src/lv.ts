import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for lv. */
export const lv: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauze',
  'video.play': 'Spēlēt',
  'video.seek': 'Meklēšana',
  'video.mute': 'Izslēgt skaņu',
  'video.unmute': 'Ieslēgt skaņu',
  'video.fullscreen': 'Pilnekrāns',
  'video.captions': 'Subtitri',
  'video.error.missingProvider':
    'Pirms VideoPlayer renderēšanas piesaistiet video nodrošinātāju funkcijā setupProviders(). Expo gadījumā lietojiet @molecule/app-video-expo kopā ar setProvider no @molecule/app-video.',
}
