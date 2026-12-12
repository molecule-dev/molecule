import * as api from '@molecule/api-realtime'
const events = []
const adapter = (name) =>
  Object.fromEntries(
    ['onConnection', 'onDisconnection', 'onMessage', 'onJoinRequest'].map((key) => [
      key,
      (fn) => events.push([name, key, fn('room')]),
    ]),
  )
api.onMessage((room) => 'first:' + room)
api.onJoinRequest((room) => room === 'private')
api.onMessage((room) => 'second:' + room)
api.onDisconnection((room) => 'left:' + room)
api.onConnection((room) => 'connected:' + room)
api.setProvider(adapter('one'))
api.onConnection((room) => 'later:' + room)
api.setProvider(adapter('two'))
api.onMessage((room) => 'replacement:' + room)
console.log(JSON.stringify(events))
