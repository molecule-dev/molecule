import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for pa. */
export const pa: Partial<VideoPlayerTranslations> = {
  'video.pause': 'ਵਿਰਾਮ',
  'video.play': 'ਖੇਡੋ',
  'video.seek': 'ਖੋਜੋ',
  'video.mute': 'ਮਿਊਟ ਕਰੋ',
  'video.unmute': 'ਅਨਮਿਊਟ ਕਰੋ',
  'video.fullscreen': 'ਪੂਰੀ ਸਕਰੀਨ',
  'video.captions': 'ਉਪ-ਸਿਰਲੇਖ',
  'video.error.missingProvider':
    'VideoPlayer ਰੈਂਡਰ ਕਰਨ ਤੋਂ ਪਹਿਲਾਂ setupProviders() ਵਿੱਚ ਵੀਡੀਓ ਪ੍ਰਦਾਤਾ ਜੋੜੋ। Expo ਲਈ @molecule/app-video ਦੇ setProvider ਨਾਲ @molecule/app-video-expo ਵਰਤੋ।',
}
