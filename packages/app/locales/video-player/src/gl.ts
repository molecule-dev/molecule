import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for gl. */
export const gl: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausa',
  'video.play': 'Reproducir',
  'video.seek': 'Buscar',
  'video.mute': 'Silenciar',
  'video.unmute': 'Activar o son',
  'video.fullscreen': 'Pantalla completa',
  'video.captions': 'Subtítulos',
  'video.error.missingProvider':
    'Vincula un provedor de vídeo en setupProviders() antes de renderizar VideoPlayer. Para Expo, usa @molecule/app-video-expo con setProvider de @molecule/app-video.',
}
