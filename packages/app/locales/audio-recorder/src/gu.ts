import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for gu. */
export const gu: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'આ બ્રાઉઝરમાં ઑડિઓ રેકોર્ડિંગ સપોર્ટેડ નથી.',
  'audioRecorder.unsupportedDevice': 'આ ઉપકરણ પર ઑડિઓ રેકોર્ડિંગ સમર્થિત નથી.',
  'audioRecorder.missingProvider':
    'setupProviders() માં ઑડિઓ રેકોર્ડિંગ ગોઠવો. {{bond}} માંથી provider આયાત કરો અને setupProviders() માં {{core}} માંથી setProvider(provider) ને કૉલ કરો.',
  'audioRecorder.error': 'રેકોર્ડિંગ નિષ્ફળ ગયું. કૃપા કરીને ફરી પ્રયાસ કરો.',
  'audioRecorder.permissionDenied': 'માઇક્રોફોન પરવાનગી નકારાઈ. ઍક્સેસ આપો અને ફરી પ્રયાસ કરો.',
  'audioRecorder.pause': 'થોભો',
  'audioRecorder.resume': 'ફરી શરૂ કરો',
  'audioRecorder.stop': 'બંધ',
  'audioRecorder.elapsed': 'વીતી ગયેલું {{time}}',
  'audioRecorder.statusPaused': 'થોભાવ્યું',
  'audioRecorder.statusProcessed': 'રેકોર્ડ કરેલ',
  'audioRecorder.statusError': 'ભૂલ',
  'audioRecorder.statusIdle': 'રેકોર્ડ કરવા માટે તૈયાર',
  'audioRecorder.group': 'ઓડિયો રેકોર્ડર',
  'audioRecorder.record': 'રેકોર્ડ',
  'audioRecorder.statusRecording': 'રેકોર્ડિંગ',
}
