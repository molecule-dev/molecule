import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for fil. */
export const fil: Partial<VideoPlayerTranslations> = {
  'video.pause': 'I-pause',
  'video.play': 'I-play',
  'video.seek': 'Hanapin',
  'video.mute': 'I-mute',
  'video.unmute': 'I-unmute',
  'video.fullscreen': 'Buong screen',
  'video.captions': 'Mga subtitle',
  'video.error.missingProvider':
    'Ikabit ang isang video provider sa setupProviders() bago i-render ang VideoPlayer. Para sa Expo, gamitin ang @molecule/app-video-expo kasama ng setProvider mula sa @molecule/app-video.',
}
