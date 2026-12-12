import * as api from '@molecule/api-bond'
const output = []
function capture(fn) {
  try {
    output.push(fn() ?? null)
  } catch (e) {
    output.push(e.message)
  }
}
api.configure({ strict: true, verbose: true })
api.expectBond('a')
api.expectBond('b')
api.expectBond('a')
api.bond('b', 'named', 'v')
capture(api.validateBonds)
capture(() => api.bond('b', 'named', 'v2'))
api.bond('a', 'first')
capture(() => api.bond('a', 'second'))
capture(api.validateBonds)
api.bond('b', 'ready')
capture(api.validateBonds)
api.bond('a', null)
output.push(api.isBonded('a'), api.isBonded('b', 'named'))
api.bond('b', 'empty', null)
output.push(api.isBonded('b', 'empty'), [...api.getAll('b')])
capture(() => api.require('b', 'empty'))
api.reset()
output.push(api.config.strict, api.config.verbose, api.getAll('b').size)
capture(api.validateBonds)
api.unexpectBond('b')
api.unexpectBond('a')
capture(api.validateBonds)
api.configure({ strict: false })
api.bond('a', '')
capture(() => api.require('a'))
api.bond('a', 'final')
capture(() => api.require('a'))
console.log(JSON.stringify(output))
