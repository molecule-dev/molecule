import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ca. */
export const ca: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausa',
  'video.play': 'Reprodueix',
  'video.seek': 'Salta',
  'video.mute': 'Silencia',
  'video.unmute': 'Activa el so',
  'video.fullscreen': 'Pantalla completa',
  'video.captions': 'Subtítols',
  'video.error.missingProvider':
    'Vinculeu un proveïdor de vídeo a setupProviders() abans de renderitzar VideoPlayer. Per a Expo, feu servir @molecule/app-video-expo amb setProvider de @molecule/app-video.',
}
