import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for is. */
export const is: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Gera hlé',
  'video.play': 'Spila',
  'video.seek': 'Leita',
  'video.mute': 'Þagga',
  'video.unmute': 'Afþagga',
  'video.fullscreen': 'Fullur skjár',
  'video.captions': 'Skjátextar',
  'video.error.missingProvider':
    'Tengdu myndbandsveitu í setupProviders() áður en VideoPlayer er birtur. Fyrir Expo skaltu nota @molecule/app-video-expo með setProvider úr @molecule/app-video.',
}
