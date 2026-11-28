import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for te. */
export const te: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'ఈ బ్రౌజర్‌లో ఆడియో రికార్డింగ్ సపోర్ట్ చేయబడదు',
  'audioRecorder.unsupportedDevice': 'ఈ పరికరంలో ఆడియో రికార్డింగ్ సపోర్ట్ చేయబడదు',
  'audioRecorder.missingProvider':
    'setupProviders()లో ఆడియో రికార్డింగ్‌ను కాన్ఫిగర్ చేయండి. setupProviders() లో provider {{bond}} నుండి ఇంపోర్ట్ చేసి, setProvider(provider) {{core}} నుండి కాల్ చేయండి.',
  'audioRecorder.error': 'రికార్డింగ్ విఫలమైంది. దయచేసి మళ్ళీ ప్రయత్నించండి.',
  'audioRecorder.permissionDenied':
    'మైక్రోఫోన్ అనుమతి నిరాకరించబడింది. యాక్సెస్ ఇచ్చి, మళ్ళీ ప్రయత్నించండి.',
  'audioRecorder.pause': 'విరామం',
  'audioRecorder.resume': 'పునఃప్రారంభం',
  'audioRecorder.stop': 'ఆపండి',
  'audioRecorder.elapsed': 'గడిచిపోయింది {{time}}',
  'audioRecorder.statusPaused': 'పాజ్ చేయబడింది',
  'audioRecorder.statusProcessed': 'రికార్డ్ చేయబడింది',
  'audioRecorder.statusError': 'లోపం',
  'audioRecorder.statusIdle': 'రికార్డ్ చేయడానికి సిద్ధంగా ఉంది',
  'audioRecorder.group': 'ఆడియో రికార్డర్',
  'audioRecorder.record': 'రికార్డ్',
  'audioRecorder.statusRecording': 'రికార్డింగ్',
}
