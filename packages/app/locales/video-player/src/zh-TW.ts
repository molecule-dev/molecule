import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for zh-TW. */
export const zhTW: Partial<VideoPlayerTranslations> = {
  'video.pause': '暫停',
  'video.play': '玩',
  'video.seek': '跳轉',
  'video.mute': '靜音',
  'video.unmute': '取消靜音',
  'video.fullscreen': '全螢幕',
  'video.captions': '字幕',
  'video.error.missingProvider':
    '呈現 VideoPlayer 前，請在 setupProviders() 中繫結視訊供應器。使用 Expo 時，請搭配 @molecule/app-video 的 setProvider 使用 @molecule/app-video-expo。',
}
