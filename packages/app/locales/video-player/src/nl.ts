import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for nl. */
export const nl: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauzeren',
  'video.play': 'Afspelen',
  'video.seek': 'Afspeelpositie',
  'video.mute': 'Dempen',
  'video.unmute': 'Dempen opheffen',
  'video.fullscreen': 'Volledig scherm',
  'video.captions': 'Ondertitels',
  'video.error.missingProvider':
    'Koppel een videoprovider in setupProviders() voordat VideoPlayer wordt gerenderd. Gebruik voor Expo @molecule/app-video-expo met setProvider uit @molecule/app-video.',
}
