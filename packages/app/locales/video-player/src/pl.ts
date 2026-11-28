import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for pl. */
export const pl: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Pauza',
  'video.play': 'Odtwórz',
  'video.seek': 'Przewijanie',
  'video.mute': 'Wycisz',
  'video.unmute': 'Włącz dźwięk',
  'video.fullscreen': 'Pełny ekran',
  'video.captions': 'Napisy',
  'video.error.missingProvider':
    'Powiąż dostawcę wideo w setupProviders() przed wyrenderowaniem VideoPlayer. W Expo użyj @molecule/app-video-expo z funkcją setProvider z @molecule/app-video.',
}
