import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for da. */
export const da: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Sæt på pause',
  'video.play': 'Afspil',
  'video.seek': 'Søg',
  'video.mute': 'Slå lyden fra',
  'video.unmute': 'Slå lyden til',
  'video.fullscreen': 'Fuld skærm',
  'video.captions': 'Undertekster',
  'video.error.missingProvider':
    'Tilknyt en videoudbyder i setupProviders(), før VideoPlayer gengives. Til Expo skal du bruge @molecule/app-video-expo med setProvider fra @molecule/app-video.',
}
