import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for th. */
export const th: Partial<VideoPlayerTranslations> = {
  'video.pause': 'หยุดชั่วคราว',
  'video.play': 'เล่น',
  'video.seek': 'เลื่อน',
  'video.mute': 'ปิดเสียง',
  'video.unmute': 'เปิดเสียง',
  'video.fullscreen': 'เต็มหน้าจอ',
  'video.captions': 'คำบรรยาย',
  'video.error.missingProvider':
    'เชื่อมผู้ให้บริการวิดีโอใน setupProviders() ก่อนเรนเดอร์ VideoPlayer สำหรับ Expo ให้ใช้ @molecule/app-video-expo ร่วมกับ setProvider จาก @molecule/app-video',
}
