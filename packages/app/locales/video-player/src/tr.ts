import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for tr. */
export const tr: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Duraklat',
  'video.play': 'Oynat',
  'video.seek': 'Sarma',
  'video.mute': 'Sesi kapat',
  'video.unmute': 'Sesi aç',
  'video.fullscreen': 'Tam ekran',
  'video.captions': 'Altyazılar',
  'video.error.missingProvider':
    'VideoPlayer bileşenini oluşturmadan önce setupProviders() içinde bir video sağlayıcısı bağlayın. Expo için @molecule/app-video-expo paketini @molecule/app-video paketindeki setProvider ile kullanın.',
}
