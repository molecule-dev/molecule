import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for et. */
export const et: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Paus',
  'video.play': 'Mängi',
  'video.seek': 'Otsi',
  'video.mute': 'Vaigista',
  'video.unmute': 'Taasta heli',
  'video.fullscreen': 'Täisekraan',
  'video.captions': 'Subtiitrid',
  'video.error.missingProvider':
    'Ühenda video pakkuja funktsioonis setupProviders() enne VideoPlayeri renderdamist. Expo puhul kasuta paketti @molecule/app-video-expo koos paketist @molecule/app-video pärit funktsiooniga setProvider.',
}
