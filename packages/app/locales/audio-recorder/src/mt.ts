import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for mt. */
export const mt: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': "Ir-reġistrazzjoni tal-awdjo mhijiex appoġġjata f'dan il-browser",
  'audioRecorder.unsupportedDevice':
    'Ir-reġistrazzjoni tal-awdjo mhijiex appoġġjata fuq dan l-apparat',
  'audioRecorder.missingProvider':
    "Ikkonfigura r-reġistrazzjoni tal-awdjo f'setupProviders(). Importa provider minn {{bond}} u sejjaħ setProvider(provider) minn {{core}} fi setupProviders().",
  'audioRecorder.error': "Ir-reġistrazzjoni falliet. Jekk jogħġbok erġa' pprova.",
  'audioRecorder.permissionDenied':
    "Permess tal-mikrofonu miċħud. Ippermetti l-aċċess u erġa' pprova.",
  'audioRecorder.pause': 'Pawża',
  'audioRecorder.resume': 'Sommarju',
  'audioRecorder.stop': 'Waqqaf',
  'audioRecorder.elapsed': 'Għadda {{time}}',
  'audioRecorder.statusPaused': 'Pawża',
  'audioRecorder.statusProcessed': 'Reġistrat',
  'audioRecorder.statusError': 'Żball',
  'audioRecorder.statusIdle': 'Lest biex tirrekordja',
  'audioRecorder.group': 'Reġistratur tal-awdjo',
  'audioRecorder.record': 'Rekord',
  'audioRecorder.statusRecording': 'Reġistrazzjoni',
}
