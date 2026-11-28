import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for uz. */
export const uz: Partial<VideoPlayerTranslations> = {
  'video.pause': "To'xtatib turish",
  'video.play': "O'yin",
  'video.seek': 'Izlash',
  'video.mute': "Ovozni o'chirish",
  'video.unmute': 'Ovozni yoqish',
  'video.fullscreen': "To'liq ekran",
  'video.captions': 'Subtitrlar',
  'video.error.missingProvider':
    'VideoPlayerʼni renderlashdan oldin setupProviders() ichida video provayderni ulang. Expo uchun @molecule/app-video-expo paketini @molecule/app-video paketidagi setProvider bilan ishlating.',
}
