import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for id. */
export const id: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Jeda',
  'video.play': 'Putar',
  'video.seek': 'Posisi pemutaran',
  'video.mute': 'Bisukan',
  'video.unmute': 'Suarakan',
  'video.fullscreen': 'Layar penuh',
  'video.captions': 'Subtitel',
  'video.error.missingProvider':
    'Hubungkan penyedia video di setupProviders() sebelum merender VideoPlayer. Untuk Expo, gunakan @molecule/app-video-expo dengan setProvider dari @molecule/app-video.',
}
