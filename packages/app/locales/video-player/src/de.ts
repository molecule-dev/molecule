import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for de. */
export const de: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausieren',
  'video.play': 'Abspielen',
  'video.seek': 'Spulen',
  'video.mute': 'Stumm schalten',
  'video.unmute': 'Stummschaltung aufheben',
  'video.fullscreen': 'Vollbild',
  'video.captions': 'Untertitel',
  'video.error.missingProvider':
    'Binden Sie vor dem Rendern von VideoPlayer einen Videoanbieter in setupProviders() ein. Verwenden Sie für Expo @molecule/app-video-expo mit setProvider aus @molecule/app-video.',
}
