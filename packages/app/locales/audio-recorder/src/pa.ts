import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for pa. */
export const pa: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'ਇਸ ਬ੍ਰਾਊਜ਼ਰ ਵਿੱਚ ਆਡੀਓ ਰਿਕਾਰਡਿੰਗ ਸਮਰਥਿਤ ਨਹੀਂ ਹੈ।',
  'audioRecorder.unsupportedDevice': "ਇਸ ਡਿਵਾਈਸ 'ਤੇ ਆਡੀਓ ਰਿਕਾਰਡਿੰਗ ਸਮਰਥਿਤ ਨਹੀਂ ਹੈ।",
  'audioRecorder.missingProvider':
    'setupProviders() ਵਿੱਚ ਆਡੀਓ ਰਿਕਾਰਡਿੰਗ ਕੌਂਫਿਗਰ ਕਰੋ। {{bond}} ਤੋਂ provider ਆਯਾਤ ਕਰੋ ਅਤੇ setupProviders() ਵਿੱਚ {{core}} ਤੋਂ setProvider(provider) ਨੂੰ ਕਾਲ ਕਰੋ।',
  'audioRecorder.error': 'ਰਿਕਾਰਡਿੰਗ ਅਸਫਲ ਰਹੀ। ਕਿਰਪਾ ਕਰਕੇ ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ।',
  'audioRecorder.permissionDenied':
    'ਮਾਈਕ੍ਰੋਫ਼ੋਨ ਇਜਾਜ਼ਤ ਤੋਂ ਇਨਕਾਰ ਕੀਤਾ ਗਿਆ। ਪਹੁੰਚ ਦਿਓ ਅਤੇ ਦੁਬਾਰਾ ਕੋਸ਼ਿਸ਼ ਕਰੋ।',
  'audioRecorder.pause': 'ਵਿਰਾਮ',
  'audioRecorder.resume': 'ਰੈਜ਼ਿਊਮੇ',
  'audioRecorder.stop': 'ਰੂਕੋ',
  'audioRecorder.elapsed': 'ਬੀਤ ਗਿਆ {{time}}',
  'audioRecorder.statusPaused': 'ਰੁਕਿਆ ਹੋਇਆ',
  'audioRecorder.statusProcessed': 'ਰਿਕਾਰਡ ਕੀਤਾ ਗਿਆ',
  'audioRecorder.statusError': 'ਗਲਤੀ',
  'audioRecorder.statusIdle': 'ਰਿਕਾਰਡ ਕਰਨ ਲਈ ਤਿਆਰ',
  'audioRecorder.group': 'ਆਡੀਓ ਰਿਕਾਰਡਰ',
  'audioRecorder.record': 'ਰਿਕਾਰਡ',
  'audioRecorder.statusRecording': 'ਰਿਕਾਰਡਿੰਗ',
}
