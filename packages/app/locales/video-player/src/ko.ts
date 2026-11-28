import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ko. */
export const ko: Partial<VideoPlayerTranslations> = {
  'video.pause': '일시정지',
  'video.play': '재생',
  'video.seek': '탐색',
  'video.mute': '음소거',
  'video.unmute': '음소거 해제',
  'video.fullscreen': '전체 화면',
  'video.captions': '자막',
  'video.error.missingProvider':
    'VideoPlayer를 렌더링하기 전에 setupProviders()에서 동영상 프로바이더를 연결하세요. Expo에서는 @molecule/app-video의 setProvider와 함께 @molecule/app-video-expo를 사용하세요.',
}
