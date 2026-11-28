import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for it. */
export const it: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausa',
  'video.play': 'Riproduci',
  'video.seek': 'Posizione di riproduzione',
  'video.mute': 'Disattiva audio',
  'video.unmute': 'Attiva audio',
  'video.fullscreen': 'Schermo intero',
  'video.captions': 'Sottotitoli',
  'video.error.missingProvider':
    'Collega un provider video in setupProviders() prima di eseguire il rendering di VideoPlayer. Per Expo, usa @molecule/app-video-expo con setProvider da @molecule/app-video.',
}
