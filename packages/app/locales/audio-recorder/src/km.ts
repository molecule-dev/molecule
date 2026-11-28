import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for km. */
export const km: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'ការថតសំឡេងមិនត្រូវបានគាំទ្រនៅក្នុងកម្មវិធីរុករកតាមអ៊ីនធឺណិតនេះទេ',
  'audioRecorder.unsupportedDevice': 'ឧបករណ៍នេះមិនគាំទ្រការថតសំឡេងទេ',
  'audioRecorder.missingProvider':
    'កំណត់រចនាសម្ព័ន្ធការថតសំឡេងនៅក្នុង setupProviders()។ នាំចូល provider ពី {{bond}} ហើយ​ហៅ setProvider(provider) ពី {{core}} ក្នុង setupProviders() ។',
  'audioRecorder.error': 'ការថតបានបរាជ័យ។ សូមព្យាយាមម្តងទៀត។',
  'audioRecorder.permissionDenied':
    'ការអនុញ្ញាតឱ្យចូលប្រើមីក្រូហ្វូនត្រូវបានបដិសេធ។ អនុញ្ញាតឱ្យចូលប្រើ ហើយព្យាយាមម្តងទៀត។',
  'audioRecorder.pause': 'ផ្អាក',
  'audioRecorder.resume': 'ប្រវត្តិរូបសង្ខេប',
  'audioRecorder.stop': 'ឈប់',
  'audioRecorder.elapsed': 'កន្លងផុតទៅ {{time}}',
  'audioRecorder.statusPaused': 'បានផ្អាក',
  'audioRecorder.statusProcessed': 'បានថតទុក',
  'audioRecorder.statusError': 'កំហុស',
  'audioRecorder.statusIdle': 'រួចរាល់ដើម្បីថត',
  'audioRecorder.group': 'ឧបករណ៍ថតសំឡេង',
  'audioRecorder.record': 'ថត',
  'audioRecorder.statusRecording': 'ការថតសំឡេង',
}
