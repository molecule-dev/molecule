import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for cy. */
export const cy: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Ni chefnogir recordio sain yn y porwr hwn',
  'audioRecorder.unsupportedDevice': 'Ni chefnogir recordio sain ar y ddyfais hon',
  'audioRecorder.missingProvider':
    'Ffurfweddwch recordio sain yn setupProviders(). Mewnforiwch provider o {{bond}} a galwch setProvider(provider) o {{core}} yn setupProviders().',
  'audioRecorder.error': 'Methodd y recordiad. Rhowch gynnig arall arni.',
  'audioRecorder.permissionDenied':
    'Gwrthodwyd caniatâd meicroffon. Caniatewch fynediad a cheisiwch eto.',
  'audioRecorder.pause': 'Oedi',
  'audioRecorder.resume': 'Ail-ddechrau',
  'audioRecorder.stop': 'Stopiwch',
  'audioRecorder.elapsed': 'Wedi mynd heibio {{time}}',
  'audioRecorder.statusPaused': "Wedi'i oedi",
  'audioRecorder.statusProcessed': "Wedi'i recordio",
  'audioRecorder.statusError': 'Gwall',
  'audioRecorder.statusIdle': 'Yn barod i recordio',
  'audioRecorder.group': 'Recordydd sain',
  'audioRecorder.record': 'Record',
  'audioRecorder.statusRecording': 'Recordio',
}
