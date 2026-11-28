import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for fr. */
export const fr: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Mettre en pause',
  'video.play': 'Lecture',
  'video.seek': 'Déplacer',
  'video.mute': 'Couper le son',
  'video.unmute': 'Rétablir le son',
  'video.fullscreen': 'Plein écran',
  'video.captions': 'Sous-titres',
  'video.error.missingProvider':
    'Liez un fournisseur vidéo dans setupProviders() avant d’effectuer le rendu de VideoPlayer. Pour Expo, utilisez @molecule/app-video-expo avec setProvider de @molecule/app-video.',
}
