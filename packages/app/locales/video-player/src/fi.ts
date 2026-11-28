import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for fi. */
export const fi: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Tauko',
  'video.play': 'Toista',
  'video.seek': 'Kelaa',
  'video.mute': 'Mykistä',
  'video.unmute': 'Poista mykistys',
  'video.fullscreen': 'Koko näyttö',
  'video.captions': 'Tekstitys',
  'video.error.missingProvider':
    'Liitä videopalveluntarjoaja setupProviders()-funktiossa ennen VideoPlayerin renderöintiä. Käytä Expossa pakettia @molecule/app-video-expo ja paketin @molecule/app-video setProvider-funktiota.',
}
