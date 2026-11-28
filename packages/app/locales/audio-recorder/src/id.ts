import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for id. */
export const id: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Jeda',
  'audioRecorder.resume': 'Lanjutkan',
  'audioRecorder.statusPaused': 'Dijeda',
  'audioRecorder.unsupported': 'Perekaman audio tidak didukung di browser ini.',
  'audioRecorder.unsupportedDevice': 'Perekaman audio tidak didukung di perangkat ini.',
  'audioRecorder.missingProvider':
    'Konfigurasikan perekaman audio di setupProviders(). Impor provider dari {{bond}} dan panggil setProvider(provider) dari {{core}} di setupProviders().',
  'audioRecorder.error': 'Perekaman gagal. Silakan coba lagi.',
  'audioRecorder.permissionDenied':
    'Izin penggunaan mikrofon ditolak. Izinkan akses dan coba lagi.',
  'audioRecorder.stop': 'Berhenti',
  'audioRecorder.elapsed': 'Waktu berlalu {{time}}',
  'audioRecorder.statusProcessed': 'Tercatat',
  'audioRecorder.statusError': 'Kesalahan',
  'audioRecorder.statusIdle': 'Siap merekam',
  'audioRecorder.group': 'Perekam audio',
  'audioRecorder.record': 'Catatan',
  'audioRecorder.statusRecording': 'Rekaman',
}
