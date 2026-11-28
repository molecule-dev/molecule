import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for az. */
export const az: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Bu brauzerdə səs yazısı dəstəklənmir',
  'audioRecorder.unsupportedDevice': 'Bu cihazda səs yazısı dəstəklənmir',
  'audioRecorder.missingProvider':
    'setupProviders() daxilində səs yazısını konfiqurasiya edin. {{bond}}-dan provider idxal edin və setupProviders()-də {{core}}-dan setProvider(provider) çağırın.',
  'audioRecorder.error': 'Qeydə alma uğursuz oldu. Yenidən cəhd edin.',
  'audioRecorder.permissionDenied':
    'Mikrofon icazəsi rədd edildi. Girişə icazə verin və yenidən cəhd edin.',
  'audioRecorder.pause': 'Fasilə',
  'audioRecorder.resume': 'CV',
  'audioRecorder.stop': 'Dayan',
  'audioRecorder.elapsed': 'Keçmiş {{time}}',
  'audioRecorder.statusPaused': 'Dayandırıldı',
  'audioRecorder.statusProcessed': 'Qeydə alınıb',
  'audioRecorder.statusError': 'Xəta',
  'audioRecorder.statusIdle': 'Qeyd etməyə hazırdır',
  'audioRecorder.group': 'Səs yazıcı',
  'audioRecorder.record': 'Qeyd',
  'audioRecorder.statusRecording': 'Yazma',
}
