import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ms. */
export const ms: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Jeda',
  'video.play': 'Main',
  'video.seek': 'Kedudukan main balik',
  'video.mute': 'Bisukan',
  'video.unmute': 'Nyahbisu',
  'video.fullscreen': 'Skrin penuh',
  'video.captions': 'Sarikata',
  'video.error.missingProvider':
    'Pautkan pembekal video dalam setupProviders() sebelum memaparkan VideoPlayer. Untuk Expo, gunakan @molecule/app-video-expo dengan setProvider daripada @molecule/app-video.',
}
