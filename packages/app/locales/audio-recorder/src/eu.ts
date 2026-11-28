import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for eu. */
export const eu: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Audio grabaketa ez da onartzen arakatzaile honetan',
  'audioRecorder.unsupportedDevice': 'Audio grabaketa ez da onartzen gailu honetan',
  'audioRecorder.missingProvider':
    'Konfiguratu audio grabaketa setupProviders() funtzioan. Inportatu provider {{bond}}-tik eta deitu setProvider(provider) {{core}}-tik setupProviders()-n.',
  'audioRecorder.error': 'Grabaketak huts egin du. Saiatu berriro.',
  'audioRecorder.permissionDenied':
    'Mikrofonoaren baimena ukatuta. Eman sarbidea eta saiatu berriro.',
  'audioRecorder.pause': 'Pausatu',
  'audioRecorder.resume': 'Curriculuma',
  'audioRecorder.stop': 'Gelditu',
  'audioRecorder.elapsed': 'Iragana {{time}}',
  'audioRecorder.statusPaused': 'Pausatua',
  'audioRecorder.statusProcessed': 'Grabatua',
  'audioRecorder.statusError': 'Errorea',
  'audioRecorder.statusIdle': 'Grabatzeko prest',
  'audioRecorder.group': 'Audio grabagailua',
  'audioRecorder.record': 'Erregistroa',
  'audioRecorder.statusRecording': 'Grabaketa',
}
