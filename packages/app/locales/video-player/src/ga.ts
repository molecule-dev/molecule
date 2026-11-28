import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ga. */
export const ga: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Sos',
  'video.play': 'Seinn',
  'video.seek': 'Cuardaigh',
  'video.mute': 'Gan fuaim',
  'video.unmute': 'Le fuaim',
  'video.fullscreen': 'Lánscáileán',
  'video.captions': 'Fotheidil',
  'video.error.missingProvider':
    'Ceangail soláthraí físe in setupProviders() sula rindreálann tú VideoPlayer. I gcás Expo, úsáid @molecule/app-video-expo le setProvider ó @molecule/app-video.',
}
