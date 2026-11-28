import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for bn. */
export const bn: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'এই ব্রাউজারে অডিও রেকর্ডিং সমর্থিত নয়।',
  'audioRecorder.unsupportedDevice': 'এই ডিভাইসে অডিও রেকর্ডিং সমর্থিত নয়।',
  'audioRecorder.missingProvider':
    'setupProviders()-এ অডিও রেকর্ডিং কনফিগার করুন। {{bond}} থেকে provider ইম্পোর্ট করুন এবং setupProviders()-এ {{core}} থেকে setProvider(provider) কল করুন।',
  'audioRecorder.error': 'রেকর্ডিং ব্যর্থ হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।',
  'audioRecorder.permissionDenied':
    'মাইক্রোফোন ব্যবহারের অনুমতি নেই। অ্যাক্সেসের অনুমতি দিয়ে আবার চেষ্টা করুন।',
  'audioRecorder.pause': 'বিরতি',
  'audioRecorder.resume': 'জীবনবৃত্তান্ত',
  'audioRecorder.stop': 'থামুন',
  'audioRecorder.elapsed': 'অতিক্রান্ত {{time}}',
  'audioRecorder.statusPaused': 'বিরতি দেওয়া হয়েছে',
  'audioRecorder.statusProcessed': 'রেকর্ড করা হয়েছে',
  'audioRecorder.statusError': 'ত্রুটি',
  'audioRecorder.statusIdle': 'রেকর্ড করার জন্য প্রস্তুত',
  'audioRecorder.group': 'অডিও রেকর্ডার',
  'audioRecorder.record': 'রেকর্ড',
  'audioRecorder.statusRecording': 'রেকর্ডিং',
}
