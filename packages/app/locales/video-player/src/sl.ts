import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for sl. */
export const sl: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Začasno ustavi',
  'video.play': 'Predvajaj',
  'video.seek': 'Previjanje',
  'video.mute': 'Utišaj',
  'video.unmute': 'Vklopi zvok',
  'video.fullscreen': 'Cel zaslon',
  'video.captions': 'Podnapisi',
  'video.error.missingProvider':
    'Povežite ponudnika videa v setupProviders(), preden izrišete VideoPlayer. Za Expo uporabite @molecule/app-video-expo s funkcijo setProvider iz @molecule/app-video.',
}
