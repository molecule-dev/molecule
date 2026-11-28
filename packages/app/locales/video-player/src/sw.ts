import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for sw. */
export const sw: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Sitisha',
  'video.play': 'Cheza',
  'video.seek': 'Mahali pa kucheza',
  'video.mute': 'Zima sauti',
  'video.unmute': 'Washa sauti',
  'video.fullscreen': 'Skrini kamili',
  'video.captions': 'Manukuu',
  'video.error.missingProvider':
    'Unganisha mtoa huduma wa video katika setupProviders() kabla ya kuonyesha VideoPlayer. Kwa Expo, tumia @molecule/app-video-expo pamoja na setProvider kutoka @molecule/app-video.',
}
