import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for eu. */
export const eu: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pausatu',
  'video.play': 'Jolastu',
  'video.seek': 'Bilatu',
  'video.mute': 'Mututu',
  'video.unmute': 'Desmututu',
  'video.fullscreen': 'Pantaila osoa',
  'video.captions': 'Azpitituluak',
  'video.error.missingProvider':
    'Lotu bideo-hornitzaile bat setupProviders() funtzioan VideoPlayer errendatu aurretik. Expo-rako, erabili @molecule/app-video-expo @molecule/app-video paketeko setProvider funtzioarekin.',
}
