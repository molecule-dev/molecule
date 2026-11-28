import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ga. */
export const ga: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Ní thacaítear le taifeadadh fuaime sa bhrabhsálaí seo',
  'audioRecorder.unsupportedDevice': 'Ní thacaítear le taifeadadh fuaime ar an ngléas seo',
  'audioRecorder.missingProvider':
    'Cumraigh taifeadadh fuaime in setupProviders(). Iompórtáil provider ó {{bond}} agus glaoigh ar setProvider(provider) ó {{core}} i setupProviders().',
  'audioRecorder.error': 'Theip ar an taifeadadh. Déan iarracht arís.',
  'audioRecorder.permissionDenied':
    'Cead micreafóin diúltaithe. Ceadaigh rochtain agus déan iarracht arís.',
  'audioRecorder.pause': 'Sos',
  'audioRecorder.resume': 'Atosú',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Imithe thart {{time}}',
  'audioRecorder.statusPaused': 'Sosaithe',
  'audioRecorder.statusProcessed': 'Taifeadta',
  'audioRecorder.statusError': 'Earráid',
  'audioRecorder.statusIdle': 'Réidh le taifeadadh',
  'audioRecorder.group': 'Taifeadán fuaime',
  'audioRecorder.record': 'Taifead',
  'audioRecorder.statusRecording': 'Taifeadadh',
}
