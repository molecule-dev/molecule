import * as registry from '@molecule/api-bond'
function failure(operation) {
  try {
    operation()
  } catch (error) {
    console.log(error.message)
    return
  }
  throw new Error('Expected registry rejection')
}
registry.expectBond('database')
registry.expectBond('ai')
registry.bond('ai', 'local', 'first')
failure(registry.validateBonds)
failure(() => registry.require('database'))
failure(() => registry.require('ai', 'absent'))
registry.bond('ai', 'default')
registry.bond('database', 'sqlite')
registry.validateBonds()
registry.configure({ strict: true })
failure(() => registry.bond('ai', 'replacement'))
failure(() => registry.bond('ai', 'local', 'second'))
console.log(registry.require('ai'))
console.log(registry.require('ai', 'local'))
console.log(registry.unbond('ai', 'local'))
console.log(registry.unbond('ai', 'local'))
registry.reset()
failure(registry.validateBonds)
