import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for cy. */
export const cy: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Oedi',
  'video.play': 'Chwarae',
  'video.seek': 'Chwilio',
  'video.mute': 'Tawelu',
  'video.unmute': 'Dadtawelu',
  'video.fullscreen': 'Sgrin lawn',
  'video.captions': 'Isdeitlau',
  'video.error.missingProvider':
    'Cysylltwch ddarparwr fideo yn setupProviders() cyn rendro VideoPlayer. Ar gyfer Expo, defnyddiwch @molecule/app-video-expo gyda setProvider o @molecule/app-video.',
}
