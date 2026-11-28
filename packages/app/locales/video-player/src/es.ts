import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for es. */
export const es: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausar',
  'video.play': 'Reproducir',
  'video.seek': 'Posición de reproducción',
  'video.mute': 'Silenciar',
  'video.unmute': 'Activar sonido',
  'video.fullscreen': 'Pantalla completa',
  'video.captions': 'Subtítulos',
  'video.error.missingProvider':
    'Vincula un proveedor de video en setupProviders() antes de renderizar VideoPlayer. Para Expo, usa @molecule/app-video-expo con setProvider de @molecule/app-video.',
}
