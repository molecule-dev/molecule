import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for lo. */
export const lo: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'ບຣາວເຊີນີ້ບໍ່ຮອງຮັບການບັນທຶກສຽງ',
  'audioRecorder.unsupportedDevice': 'ອຸປະກອນນີ້ບໍ່ຮອງຮັບການບັນທຶກສຽງ',
  'audioRecorder.missingProvider':
    'ຕັ້ງຄ່າການບັນທຶກສຽງໃນ setupProviders(). ນຳເຂົ້າ provider ຈາກ {{bond}} ແລະ ເອີ້ນ setProvider(provider) ຈາກ {{core}} ໃນ setupProviders().',
  'audioRecorder.error': 'ການບັນທຶກບໍ່ສຳເລັດ. ກະລຸນາລອງໃໝ່ອີກຄັ້ງ.',
  'audioRecorder.permissionDenied':
    'ການອະນຸຍາດເຂົ້າໃຊ້ໄມໂຄຣໂຟນຖືກປະຕິເສດ. ອະນຸຍາດການເຂົ້າເຖິງແລະລອງໃໝ່.',
  'audioRecorder.pause': 'ຢຸດຊົ່ວຄາວ',
  'audioRecorder.resume': 'ປະຫວັດຫຍໍ້',
  'audioRecorder.stop': 'ຢຸດ',
  'audioRecorder.elapsed': 'ຜ່ານໄປ {{time}}',
  'audioRecorder.statusPaused': 'ຢຸດຊົ່ວຄາວແລ້ວ',
  'audioRecorder.statusProcessed': 'ບັນທຶກໄວ້ແລ້ວ',
  'audioRecorder.statusError': 'ຜິດພາດ',
  'audioRecorder.statusIdle': 'ພ້ອມທີ່ຈະບັນທຶກແລ້ວ',
  'audioRecorder.group': 'ເຄື່ອງບັນທຶກສຽງ',
  'audioRecorder.record': 'ບັນທຶກ',
  'audioRecorder.statusRecording': 'ການບັນທຶກສຽງ',
}
