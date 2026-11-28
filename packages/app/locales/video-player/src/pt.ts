import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for pt. */
export const pt: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausar',
  'video.play': 'Reproduzir',
  'video.seek': 'Posição da reprodução',
  'video.mute': 'Desativar som',
  'video.unmute': 'Ativar som',
  'video.fullscreen': 'Tela cheia',
  'video.captions': 'Legendas',
  'video.error.missingProvider':
    'Vincule um provedor de vídeo em setupProviders() antes de renderizar VideoPlayer. Para Expo, use @molecule/app-video-expo com setProvider de @molecule/app-video.',
}
