import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for az. */
export const az: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Fasilə',
  'video.play': 'Oyna',
  'video.seek': 'Axtarış',
  'video.mute': 'Səssi söndür',
  'video.unmute': 'Səssi aç',
  'video.fullscreen': 'Tam ekran',
  'video.captions': 'Altyazılar',
  'video.error.missingProvider':
    'VideoPlayer komponentini göstərməzdən əvvəl setupProviders() funksiyasında video provayderini bağlayın. Expo üçün @molecule/app-video-expo paketini @molecule/app-video paketindən olan setProvider ilə istifadə edin.',
}
