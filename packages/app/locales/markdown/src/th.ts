import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Thai. */
export const th: MarkdownTranslations = {
  'markdown.components.invalid': 'components มีรายการที่ไม่ใช่คอมโพเนนต์ React หรือชื่อ element',
  'markdown.components.unsupported':
    'ผู้ให้บริการ marked ไม่สามารถใช้ components ได้ เนื่องจากส่งคืนสตริง HTML ใช้ elementAttributes เพื่อเพิ่มแอตทริบิวต์',
  'markdown.elementAttributes.invalidName': '"{{name}}" ไม่ใช่ชื่อแอตทริบิวต์ (บน <{{element}}>)',
  'markdown.elementAttributes.refused':
    'elementAttributes ไม่สามารถตั้งค่า "{{name}}" บน <{{element}}> ได้: ตัวเรนเดอร์เป็นเจ้าของ',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes ระบุชื่อ <{{element}}> ซึ่ง markdown ไม่ได้สร้างขึ้น',
  'markdown.footnotes.backToReference': 'กลับไปที่การอ้างอิง {{reference}}',
  'markdown.footnotes.label': 'เชิงอรรถ',
  'markdown.pieceAttributes.invalid':
    'pieceAttributes ต้องเป็นเรคอร์ด, แผนที่ หรือฟังก์ชันตัวแก้ไข',
  'markdown.pieceAttributes.invalidMap':
    'แอตทริบิวต์ของชิ้นส่วน "{{pieceId}}" ต้องเป็นแผนที่ออบเจ็กต์ของแอตทริบิวต์ HTML',
  'markdown.pieceAttributes.invalidName':
    '"{{name}}" ไม่ใช่ชื่อแอตทริบิวต์ที่ถูกต้อง (สำหรับชิ้นส่วน "{{pieceId}}")',
  'markdown.pieceAttributes.invalidValue':
    'ค่า pieceAttributes สำหรับ "{{name}}" บนชิ้นส่วน "{{pieceId}}" ต้องเป็นสตริง บูลีน หรือจำนวนจำกัด',
  'markdown.pieceAttributes.refused':
    'pieceAttributes ไม่สามารถตั้งค่า "{{name}}" ให้กับชิ้นส่วน "{{pieceId}}" ได้ เนื่องจากตัวเรนเดอร์ปฏิเสธ',
}
