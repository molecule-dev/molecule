import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for English. */
export const en: VideoPlayerTranslations = {
  'video.pause': 'Pause',
  'video.play': 'Play',
  'video.seek': 'Seek',
  'video.mute': 'Mute',
  'video.unmute': 'Unmute',
  'video.fullscreen': 'Fullscreen',
  'video.captions': 'Captions',
  'video.error.missingProvider':
    'Bond a video provider in setupProviders() before rendering VideoPlayer. For Expo, use @molecule/app-video-expo with setProvider from @molecule/app-video.',
}
