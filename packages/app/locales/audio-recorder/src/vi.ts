import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for vi. */
export const vi: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Tạm dừng',
  'audioRecorder.resume': 'Tiếp tục',
  'audioRecorder.statusPaused': 'Đã tạm dừng',
  'audioRecorder.unsupported': 'Trình duyệt này không hỗ trợ ghi âm.',
  'audioRecorder.unsupportedDevice': 'Thiết bị này không hỗ trợ ghi âm.',
  'audioRecorder.missingProvider':
    'Cấu hình tính năng ghi âm trong setupProviders(). Nhập provider từ {{bond}} và gọi setProvider(provider) từ {{core}} trong setupProviders().',
  'audioRecorder.error': 'Quá trình ghi âm thất bại. Vui lòng thử lại.',
  'audioRecorder.permissionDenied':
    'Quyền truy cập micro bị từ chối. Vui lòng cho phép và thử lại.',
  'audioRecorder.stop': 'Dừng lại',
  'audioRecorder.elapsed': 'Đã trôi qua {{time}}',
  'audioRecorder.statusProcessed': 'Đã ghi âm',
  'audioRecorder.statusError': 'Lỗi',
  'audioRecorder.statusIdle': 'Sẵn sàng ghi âm',
  'audioRecorder.group': 'Máy ghi âm',
  'audioRecorder.record': 'Ghi',
  'audioRecorder.statusRecording': 'Ghi âm',
}
