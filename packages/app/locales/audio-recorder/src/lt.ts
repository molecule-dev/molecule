import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for lt. */
export const lt: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Garso įrašymas šioje naršyklėje nepalaikomas',
  'audioRecorder.unsupportedDevice': 'Garso įrašymas šiame įrenginyje nepalaikomas',
  'audioRecorder.missingProvider':
    'Sukonfigūruokite garso įrašymą funkcijoje setupProviders(). Importuokite provider iš {{bond}} ir iškvieskite setProvider(provider) iš {{core}} setupProviders() funkcijoje.',
  'audioRecorder.error': 'Įrašyti nepavyko. Bandykite dar kartą.',
  'audioRecorder.permissionDenied':
    'Mikrofono leidimas atmestas. Suteikite prieigą ir bandykite dar kartą.',
  'audioRecorder.pause': 'Pauzė',
  'audioRecorder.resume': 'Gyvenimo aprašymas',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Elapsed {{time}}',
  'audioRecorder.statusPaused': 'Pristabdyta',
  'audioRecorder.statusProcessed': 'Įrašyta',
  'audioRecorder.statusError': 'Klaida',
  'audioRecorder.statusIdle': 'Paruošta įrašyti',
  'audioRecorder.group': 'Garso įrašymo įrenginys',
  'audioRecorder.record': 'Įrašas',
  'audioRecorder.statusRecording': 'Įrašymas',
}
