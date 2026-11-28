import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for mt. */
export const mt: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pawża',
  'video.play': 'Ilgħab',
  'video.seek': 'Fittex',
  'video.mute': 'Msammar',
  'video.unmute': 'Neħħi l-msammar',
  'video.fullscreen': 'Skrin sħiħ',
  'video.captions': 'Sottotitoli',
  'video.error.missingProvider':
    'Orbot fornitur tal-vidjo f’setupProviders() qabel ma tirrendi VideoPlayer. Għal Expo, uża @molecule/app-video-expo ma’ setProvider minn @molecule/app-video.',
}
