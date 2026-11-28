import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for sw. */
export const sw: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Kurekodi sauti hakutumiki katika kivinjari hiki',
  'audioRecorder.unsupportedDevice': 'Kurekodi sauti hakutumiki kwenye kifaa hiki',
  'audioRecorder.missingProvider':
    'Sanidi kurekodi sauti katika setupProviders(). Ingiza provider kutoka {{bond}} na uite setProvider(provider) kutoka {{core}} katika setupProviders().',
  'audioRecorder.error': 'Imeshindwa kurekodi. Tafadhali jaribu tena.',
  'audioRecorder.permissionDenied':
    'Ruhusa ya maikrofoni imekataliwa. Ruhusu ufikiaji na ujaribu tena.',
  'audioRecorder.pause': 'Sitisha',
  'audioRecorder.resume': 'Wasifu',
  'audioRecorder.stop': 'Simamisha',
  'audioRecorder.elapsed': 'Imepita {{time}}',
  'audioRecorder.statusPaused': 'Imesitishwa',
  'audioRecorder.statusProcessed': 'Imerekodiwa',
  'audioRecorder.statusError': 'Hitilafu',
  'audioRecorder.statusIdle': 'Tayari kurekodi',
  'audioRecorder.group': 'Kinasa sauti',
  'audioRecorder.record': 'Rekodi',
  'audioRecorder.statusRecording': 'Kurekodi',
}
