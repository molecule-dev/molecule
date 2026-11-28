import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for zh. */
export const zh: Partial<VideoPlayerTranslations> = {
  'video.pause': '暂停',
  'video.play': '播放',
  'video.seek': '跳转',
  'video.mute': '静音',
  'video.unmute': '取消静音',
  'video.fullscreen': '全屏',
  'video.captions': '字幕',
  'video.error.missingProvider':
    '在渲染 VideoPlayer 前，请在 setupProviders() 中绑定视频提供程序。使用 Expo 时，请将 @molecule/app-video-expo 与 @molecule/app-video 中的 setProvider 配合使用。',
}
