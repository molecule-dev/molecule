import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ja. */
export const ja: Partial<VideoPlayerTranslations> = {
  'video.pause': '一時停止',
  'video.play': '再生',
  'video.seek': 'シーク',
  'video.mute': 'ミュート',
  'video.unmute': 'ミュート解除',
  'video.fullscreen': '全画面表示',
  'video.captions': '字幕',
  'video.error.missingProvider':
    'VideoPlayer をレンダリングする前に、setupProviders() で動画プロバイダーを登録してください。Expo では、@molecule/app-video の setProvider とともに @molecule/app-video-expo を使用してください。',
}
