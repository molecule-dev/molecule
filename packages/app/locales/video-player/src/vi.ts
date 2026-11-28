import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for vi. */
export const vi: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Tạm dừng',
  'video.play': 'Phát',
  'video.seek': 'Tua',
  'video.mute': 'Tắt tiếng',
  'video.unmute': 'Bật tiếng',
  'video.fullscreen': 'Toàn màn hình',
  'video.captions': 'Phụ đề',
  'video.error.missingProvider':
    'Liên kết một nhà cung cấp video trong setupProviders() trước khi kết xuất VideoPlayer. Với Expo, hãy dùng @molecule/app-video-expo cùng setProvider từ @molecule/app-video.',
}
