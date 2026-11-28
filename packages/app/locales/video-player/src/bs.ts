import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for bs. */
export const bs: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauza',
  'video.play': 'Igraj',
  'video.seek': 'Premotavanje',
  'video.mute': 'Isključi zvuk',
  'video.unmute': 'Uključi zvuk',
  'video.fullscreen': 'Cijeli ekran',
  'video.captions': 'Titlovi',
  'video.error.missingProvider':
    'Povežite pružaoca videa u setupProviders() prije prikazivanja komponente VideoPlayer. Za Expo koristite @molecule/app-video-expo sa setProvider iz @molecule/app-video.',
}
