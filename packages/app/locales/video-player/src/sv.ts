import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for sv. */
export const sv: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausa',
  'video.play': 'Spela',
  'video.seek': 'Spola',
  'video.mute': 'Ljud av',
  'video.unmute': 'Ljud på',
  'video.fullscreen': 'Helskärm',
  'video.captions': 'Undertexter',
  'video.error.missingProvider':
    'Anslut en videoleverantör i setupProviders() innan VideoPlayer renderas. För Expo använder du @molecule/app-video-expo med setProvider från @molecule/app-video.',
}
