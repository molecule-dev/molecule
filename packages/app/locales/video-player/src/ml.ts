import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ml. */
export const ml: Partial<VideoPlayerTranslations> = {
  'video.pause': 'താൽക്കാലികമായി നിർത്തുക',
  'video.play': 'കളിക്കുക',
  'video.seek': 'തിരയുക',
  'video.mute': 'മ്യൂട്ട് ചെയ്യുക',
  'video.unmute': 'അൺമ്യൂട്ട് ചെയ്യുക',
  'video.fullscreen': 'പൂർണ്ണ സ്ക്രീൻ',
  'video.captions': 'ഉപശീർഷകങ്ങൾ',
  'video.error.missingProvider':
    'VideoPlayer റെൻഡർ ചെയ്യുന്നതിന് മുമ്പ് setupProviders()-ൽ ഒരു വീഡിയോ ദാതാവിനെ ബന്ധിപ്പിക്കുക. Expo-യ്‌ക്ക് @molecule/app-video-ൽ നിന്നുള്ള setProvider-നൊപ്പം @molecule/app-video-expo ഉപയോഗിക്കുക.',
}
