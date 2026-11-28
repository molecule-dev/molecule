import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for lo. */
export const lo: Partial<VideoPlayerTranslations> = {
  'video.pause': 'ຢຸດຊົ່ວຄາວ',
  'video.play': 'ຫຼິ້ນ',
  'video.seek': 'ຄົ້ນຫາ',
  'video.mute': 'ປິດສຽງ',
  'video.unmute': 'ເປີດສຽງ',
  'video.fullscreen': 'ເຕັມຈໍ',
  'video.captions': 'ຄຳບັນຍາຍ',
  'video.error.missingProvider':
    'ເຊື່ອມຜູ້ໃຫ້ບໍລິການວິດີໂອໃນ setupProviders() ກ່ອນສະແດງ VideoPlayer. ສຳລັບ Expo ໃຫ້ໃຊ້ @molecule/app-video-expo ກັບ setProvider ຈາກ @molecule/app-video.',
}
