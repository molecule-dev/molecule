import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ta. */
export const ta: Partial<VideoPlayerTranslations> = {
  'video.pause': 'இடைநிறுத்தம்',
  'video.play': 'விளையாடு',
  'video.seek': 'தேடு',
  'video.mute': 'மியூட் செய்',
  'video.unmute': 'அன்மியூட் செய்',
  'video.fullscreen': 'முழுத்திரை',
  'video.captions': 'வசனங்கள்',
  'video.error.missingProvider':
    'VideoPlayer-ஐ ரெண்டர் செய்வதற்கு முன், setupProviders()-இல் ஒரு வீடியோ வழங்குநரை இணைக்கவும். Expo-வுக்கு @molecule/app-video-இன் setProvider உடன் @molecule/app-video-expo-ஐப் பயன்படுத்தவும்.',
}
