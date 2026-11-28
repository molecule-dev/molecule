import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for af. */
export const af: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pouseer',
  'video.play': 'Speel',
  'video.seek': 'Soek',
  'video.mute': 'Demp',
  'video.unmute': 'Ontdemp',
  'video.fullscreen': 'Volskerm',
  'video.captions': 'Onderskrifte',
  'video.error.missingProvider':
    "Koppel 'n videoverskaffer in setupProviders() voordat VideoPlayer gerender word. Gebruik vir Expo @molecule/app-video-expo saam met setProvider uit @molecule/app-video.",
}
