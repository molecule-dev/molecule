import * as qr from '@molecule/api-qr-code'
const render = []
for (const value of ['abc', 'https://example.invalid/path?a=b', 'ID 0023', 'a'.repeat(101)])
  for (const level of ['L', 'M', 'Q', 'H']) {
    const matrix = qr.buildMatrix(value, level, 2)
    const options = { size: 239, fgColor: '#132', bgColor: '#fed' }
    const modules = Array.from({ length: matrix.moduleCount }, (_, y) =>
      Array.from({ length: matrix.moduleCount }, (_, x) => matrix.isDark(y, x)),
    )
    render.push({
      value,
      level,
      modules,
      path: qr.buildSvgPath(matrix),
      svg: qr.renderSvg(matrix, options),
      png: qr.renderPng(matrix, options).toString('base64'),
    })
  }
const responses = []
for (const value of ['', 'a%2Fb', 'test'])
  for (const query of [
    { format: 'bad' },
    { errorCorrection: 'B' },
    { size: '0' },
    { size: 'abc' },
    { size: '1025' },
    { margin: '-1' },
    { margin: 'abc' },
    { format: 'svg', size: '300' },
    { format: 'png' },
    { format: 'dataUrl' },
  ]) {
    const response = {}
    await qr.createQrCodeHandler()(
      { params: { value }, query },
      {
        setHeader: (k, v) => {
          if (k === 'Content-Type') response.type = v
        },
        setStatus: (s) => (response.status = s),
        sendJson: (v) => (response.body = v),
        sendText: (v) => (response.length = v.length),
        sendBuffer: (v) => (response.length = v.length),
      },
    )
    responses.push({ value, query, response })
  }
console.log(JSON.stringify({ render, responses }))
