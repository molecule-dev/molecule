import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for uz. */
export const uz: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': "Ushbu brauzerda audio yozib olish qo'llab-quvvatlanmaydi",
  'audioRecorder.unsupportedDevice': "Ushbu qurilmada audio yozib olish qo'llab-quvvatlanmaydi",
  'audioRecorder.missingProvider':
    'Audio yozib olishni setupProviders() ichida sozlang. {{bond}} dan provider import qiling va setupProviders() da {{core}} dan setProvider(provider) ni chaqiring.',
  'audioRecorder.error': "Yozib olishda xatolik yuz berdi. Qaytadan urinib ko'ring.",
  'audioRecorder.permissionDenied':
    "Mikrofonga ruxsat berilmadi. Ruxsat bering va qaytadan urinib ko'ring.",
  'audioRecorder.pause': "To'xtatib turish",
  'audioRecorder.resume': 'Rezyume; qayta boshlash',
  'audioRecorder.stop': 'STOP',
  'audioRecorder.elapsed': "O'tgan {{time}}",
  'audioRecorder.statusPaused': "To'xtatildi",
  'audioRecorder.statusProcessed': 'Yozib olingan',
  'audioRecorder.statusError': 'Xato',
  'audioRecorder.statusIdle': 'Yozib olishga tayyor',
  'audioRecorder.group': 'Ovoz yozuvchisi',
  'audioRecorder.record': 'Yozuv',
  'audioRecorder.statusRecording': 'Yozib olish',
}
