import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for nb. */
export const nb: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Sett på pause',
  'video.play': 'Spill av',
  'video.seek': 'Søk',
  'video.mute': 'Slå av lyden',
  'video.unmute': 'Slå på lyden',
  'video.fullscreen': 'Fullskjerm',
  'video.captions': 'Undertekster',
  'video.error.missingProvider':
    'Koble til en videoleverandør i setupProviders() før VideoPlayer rendres. For Expo bruker du @molecule/app-video-expo med setProvider fra @molecule/app-video.',
}
