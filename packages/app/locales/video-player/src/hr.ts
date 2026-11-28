import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for hr. */
export const hr: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauza',
  'video.play': 'Igrati',
  'video.seek': 'Premotavanje',
  'video.mute': 'Isključi zvuk',
  'video.unmute': 'Uključi zvuk',
  'video.fullscreen': 'Cijeli zaslon',
  'video.captions': 'Titlovi',
  'video.error.missingProvider':
    'Povežite pružatelja videozapisa u setupProviders() prije iscrtavanja komponente VideoPlayer. Za Expo koristite @molecule/app-video-expo sa setProvider iz @molecule/app-video.',
}
