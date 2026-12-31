import type { MarkdownTranslations } from './types.js'

/** Markdown translations for Chinese (Simplified). */
export const zh: MarkdownTranslations = {
  'markdown.components.invalid': 'components 中包含一个既不是 React 组件也不是元素名称的条目。',
  'markdown.components.unsupported':
    'marked 提供程序无法使用 components，因为它返回 HTML 字符串。请使用 elementAttributes 添加属性。',
  'markdown.elementAttributes.invalidName': '"{{name}}" 不是属性名称（在 <{{element}}> 上）',
  'markdown.elementAttributes.refused':
    'elementAttributes 无法在 <{{element}}> 上设置 "{{name}}"：该属性由渲染器所有',
  'markdown.elementAttributes.unknownElement':
    'elementAttributes 指定了 markdown 不会生成的 <{{element}}>',
  'markdown.footnotes.backToReference': '返回引用 {{reference}}',
  'markdown.footnotes.label': '脚注',
  'markdown.pieceAttributes.invalid': 'pieceAttributes 必须是记录、映射或解析器函数。',
  'markdown.pieceAttributes.invalidMap':
    '部件"{{pieceId}}"的 pieceAttributes 必须是 HTML 属性的对象映射。',
  'markdown.pieceAttributes.invalidName': '"{{name}}"不是有效的属性名称（位于部件"{{pieceId}}"上）',
  'markdown.pieceAttributes.invalidValue':
    '部件"{{pieceId}}"的 pieceAttributes 属性值"{{name}}"必须是字符串、布尔值或有限数。',
  'markdown.pieceAttributes.refused':
    'pieceAttributes 无法将"{{name}}"设置为部件"{{pieceId}}"：渲染器拒绝此操作。',
}
