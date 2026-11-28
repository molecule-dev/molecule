import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for my. */
export const my: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'ဤဘရောက်ဆာတွင် အသံဖမ်းယူခြင်းကို မပံ့ပိုးပါ',
  'audioRecorder.unsupportedDevice': 'ဤစက်တွင် အသံဖမ်းယူခြင်းကို မပံ့ပိုးပါ',
  'audioRecorder.missingProvider':
    'setupProviders() တွင် အသံဖမ်းယူခြင်းကို သတ်မှတ်ပါ။ {{bond}} မှ provider တင်သွင်းပြီး setupProviders() ရှိ {{core}} မှ setProvider(provider) ကို ခေါ်ပါ။',
  'audioRecorder.error': 'မှတ်တမ်းတင်ခြင်း မအောင်မြင်ပါ။ ထပ်မံကြိုးစားပါ။',
  'audioRecorder.permissionDenied':
    'မိုက်ခရိုဖုန်းခွင့်ပြုချက်ကို ငြင်းပယ်ထားသည်။ ဝင်ရောက်ခွင့်ပေးပြီး ထပ်ကြိုးစားပါ။',
  'audioRecorder.pause': 'ခေတ္တရပ်ပါ',
  'audioRecorder.resume': 'ကိုယ်ရေးအကျဥ်း',
  'audioRecorder.stop': 'ရပ်',
  'audioRecorder.elapsed': 'ကုန်ဆုံးသွားသော {{time}}',
  'audioRecorder.statusPaused': 'ခေတ္တရပ်ထားသည်',
  'audioRecorder.statusProcessed': 'မှတ်တမ်းတင်ထားသည်',
  'audioRecorder.statusError': 'အမှား',
  'audioRecorder.statusIdle': 'မှတ်တမ်းတင်ရန် အသင့်ဖြစ်ပါပြီ',
  'audioRecorder.group': 'အသံဖမ်းစက်',
  'audioRecorder.record': 'မှတ်တမ်းတင်ပါ',
  'audioRecorder.statusRecording': 'မှတ်တမ်းတင်ခြင်း',
}
