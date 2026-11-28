import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for sl. */
export const sl: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Snemanje zvoka v tem brskalniku ni podprto',
  'audioRecorder.unsupportedDevice': 'Snemanje zvoka v tej napravi ni podprto',
  'audioRecorder.missingProvider':
    'Nastavite snemanje zvoka v setupProviders(). Uvozite provider iz {{bond}} in pokličite setProvider(provider) iz {{core}} v setupProviders().',
  'audioRecorder.error': 'Snemanje ni uspelo. Poskusite znova.',
  'audioRecorder.permissionDenied':
    'Dovoljenje za mikrofon zavrnjeno. Dovolite dostop in poskusite znova.',
  'audioRecorder.pause': 'Začasno ustavi',
  'audioRecorder.resume': 'Življenjepis',
  'audioRecorder.stop': 'Ustavi se',
  'audioRecorder.elapsed': 'Preteklo {{time}}',
  'audioRecorder.statusPaused': 'Zaustavljeno',
  'audioRecorder.statusProcessed': 'Posneto',
  'audioRecorder.statusError': 'Napaka',
  'audioRecorder.statusIdle': 'Pripravljeno za snemanje',
  'audioRecorder.group': 'Snemalnik zvoka',
  'audioRecorder.record': 'Zapis',
  'audioRecorder.statusRecording': 'Snemanje',
}
