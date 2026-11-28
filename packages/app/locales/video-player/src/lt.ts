import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for lt. */
export const lt: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauzė',
  'video.play': 'Žaisti',
  'video.seek': 'Ieškoti',
  'video.mute': 'Nutildyti',
  'video.unmute': 'Įjungti garsą',
  'video.fullscreen': 'Visas ekranas',
  'video.captions': 'Subtitrai',
  'video.error.missingProvider':
    'Prieš atvaizduodami VideoPlayer, funkcijoje setupProviders() susiekite vaizdo įrašų tiekėją. Jei naudojate Expo, naudokite @molecule/app-video-expo su setProvider iš @molecule/app-video.',
}
