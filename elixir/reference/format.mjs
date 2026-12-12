import { format } from 'prettier'

export const formatJson = (source) => format(source, { parser: 'json', printWidth: 100 })
