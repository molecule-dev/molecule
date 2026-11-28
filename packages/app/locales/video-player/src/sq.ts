import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for sq. */
export const sq: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauzë',
  'video.play': 'Luaj',
  'video.seek': 'Kërko',
  'video.mute': 'Pa zë',
  'video.unmute': 'Me zë',
  'video.fullscreen': 'Ekran i plotë',
  'video.captions': 'Titra',
  'video.error.missingProvider':
    'Lidh një ofrues videoje në setupProviders() para se të renderosh VideoPlayer. Për Expo, përdor @molecule/app-video-expo me setProvider nga @molecule/app-video.',
}
