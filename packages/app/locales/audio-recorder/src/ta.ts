import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ta. */
export const ta: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'இந்த உலாவியில் ஒலிப் பதிவு ஆதரிக்கப்படவில்லை.',
  'audioRecorder.unsupportedDevice': 'இந்தச் சாதனத்தில் ஒலிப் பதிவு ஆதரிக்கப்படவில்லை.',
  'audioRecorder.missingProvider':
    'setupProviders()-இல் ஒலிப் பதிவை அமைக்கவும். setupProviders()-இல் {{bond}} இலிருந்து provider இறக்குமதி செய்து, {{core}} இலிருந்து setProvider(provider) ஐ அழைக்கவும்.',
  'audioRecorder.error': 'பதிவு தோல்வியடைந்தது. மீண்டும் முயற்சிக்கவும்.',
  'audioRecorder.permissionDenied':
    'ஒலிவாங்கி அனுமதி மறுக்கப்பட்டது. அனுமதி அளித்து மீண்டும் முயற்சிக்கவும்.',
  'audioRecorder.pause': 'இடைநிறுத்தம்',
  'audioRecorder.resume': 'சுயவிவரம்',
  'audioRecorder.stop': 'நிறுத்து',
  'audioRecorder.elapsed': 'கடந்த காலம் {{time}}',
  'audioRecorder.statusPaused': 'இடைநிறுத்தப்பட்டது',
  'audioRecorder.statusProcessed': 'பதிவுசெய்யப்பட்டது',
  'audioRecorder.statusError': 'பிழை',
  'audioRecorder.statusIdle': 'பதிவு செய்ய தயார்',
  'audioRecorder.group': 'ஆடியோ ரெக்கார்டர்',
  'audioRecorder.record': 'பதிவு',
  'audioRecorder.statusRecording': 'பதிவு',
}
