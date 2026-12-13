# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/logger'
require_relative '../lib/molecule/providers/realtime/socketio'
require_relative '../lib/molecule/providers/realtime/sse'
require_relative '../lib/molecule/providers/realtime/ws'
require_relative '../lib/molecule/providers/realtime/yjs'

# In-process Socket.io client socket double for parity tests.
class FakeIoSocket
  attr_reader :id, :handshake, :emitted

  def initialize(id, nsp, auth: {})
    @id = id
    @nsp = nsp
    @handshake = { auth:, headers: {}, address: '127.0.0.1' }
    @handlers = Hash.new { |h, k| h[k] = [] }
    @any_handlers = []
    @emitted = []
  end

  def on(event, &block) = @handlers[event.to_s] << block
  def on_any(&block) = @any_handlers << block
  def join(room) = @nsp.add_to_room(room, @id)
  def leave(room) = @nsp.remove_from_room(room, @id)
  def emit(event, data) = @emitted << { event:, data: }

  def client_emit(event, payload = nil)
    @handlers[event.to_s].each { |h| h.call(payload) }
    @any_handlers.each { |h| h.call(event.to_s, payload) }
  end
end

# Minimal HTTP request double for SSE provider tests.
class FakeHttpRequest
  attr_reader :method, :url, :headers, :body, :remote_address

  def initialize(method:, url:, headers: {}, body: '')
    @method = method
    @url = url
    @headers = headers
    @body = body
    @remote_address = '127.0.0.1'
    @close_handlers = []
  end

  def on_close(&block) = @close_handlers << block
  def trigger_close = @close_handlers.each(&:call)
end

# Minimal HTTP response double capturing status, headers, and written chunks.
class FakeHttpResponse
  attr_reader :status, :headers, :chunks

  def initialize
    @status = nil
    @headers = {}
    @chunks = []
    @ended = false
  end

  def writable_ended? = @ended
  def writable_length = 0

  def write_head(status, headers = {})
    @status = status
    @headers = headers
  end

  def write(data) = @chunks << data

  def end(data = nil)
    @chunks << data if data
    @ended = true
  end

  def body = @chunks.join
  def json_body = JSON.parse(body, symbolize_names: true)
end

# Minimal WebSocket client double for ws provider tests.
class FakeWsSocket
  attr_reader :frames

  def initialize
    @handlers = Hash.new { |h, k| h[k] = [] }
    @frames = []
    @open = true
  end

  def open? = @open
  def on(event, &block) = @handlers[event.to_s] << block
  def send(text) = @frames << JSON.parse(text, symbolize_names: true)
  def receive(obj) = @handlers['message'].each { |h| h.call(JSON.generate(obj)) }

  def terminate
    @open = false
  end
end

# Parity checks for @molecule/api-realtime-socketio.
module SocketioParityChecks
  Socketio = Molecule::Providers::Realtime::Socketio

  def verify_socketio(ref)
    prov = Socketio.create_provider(deferAttach: true)
    prov.attach_http_server(Object.new)
    received, guard_calls = wire_socketio_handlers(prov)
    verify_socketio_managed_rooms(prov, ref)
    verify_socketio_protocol(prov, received, guard_calls, ref)
    prov.close
  end

  private

  def wire_socketio_handlers(prov)
    received = []
    guard_calls = []
    prov.on_message { |room, cid, ev, data| received << format_received(room, cid, ev, data) }
    prov.on_join_request do |req|
      guard_calls << { room: req[:room], auth: norm(req[:auth]) }
      req[:room] != 'secret'
    end
    [received, guard_calls]
  end

  def verify_socketio_managed_rooms(prov, ref)
    r1 = prov.create_room('lobby', maxClients: 1, persistent: false)
    assert_equal ref[:r1], norm(r1)
    id = r1[:id]
    2.times { prov.join_room(id, 'c1') }
    full_err = capture_msg { prov.join_room(id, 'c2') }
    assert_equal [ref[:fullErr], ref[:p1]], [full_err, presence_ids(prov, id)]
    verify_socketio_leave_and_errors(prov, id, ref)
  end

  def verify_socketio_leave_and_errors(prov, room_id, ref)
    prov.broadcast('no-such-room', 'ping', { ok: true })
    send_err = capture_msg { prov.send_to('missing-client', 'hi', {}) }
    assert_equal ref[:sendUnknownErr], send_err
    prov.leave_room(room_id, 'c1')
    assert_equal ref[:roomsAfterLeave], prov.get_rooms
    pres_err = capture_msg { prov.get_presence(room_id) }
    assert_equal ref[:presenceMissingErr], pres_err
  end

  def verify_socketio_protocol(prov, received, guard_calls, ref)
    sock = FakeIoSocket.new('sock-1', prov.namespace_instance, auth: { token: 'abc' })
    prov.namespace_instance.register_socket(sock)
    sock.client_emit('molecule:join', { room: 'public-room' })
    sock.client_emit('molecule:join', { room: 'secret' })
    sock.client_emit('molecule:room-send', { room: 'public-room', event: 'chat', data: { msg: 'hi' } })
    sock.client_emit('molecule:leave', { room: 'public-room' })
    assert_equal ref[:guardCalls], guard_calls
    assert_equal ref[:received], received
    assert_socketio_emits(sock.emitted, ref)
  end

  def assert_socketio_emits(emitted, ref)
    names = emitted.map { |e| e[:event] }
    denied = emitted.any? { |e| e[:event] == 'molecule:join-denied' && e[:data][:reason] == 'denied' }
    assert_equal [ref[:joinHasJoined], ref[:joinHasPresence], ref[:denyHasDenied], ref[:leaveHasLeft]],
                 [names.include?('molecule:joined'), names.include?('molecule:presence'),
                  denied, names.include?('molecule:left')]
  end
end

# Parity checks for @molecule/api-realtime-sse.
module SseParityChecks
  Sse = Molecule::Providers::Realtime::Sse

  def verify_sse(ref)
    prov = Sse.create_provider(deferAttach: true, path: '/sse', corsOrigin: '*')
    received = wire_sse_handlers(prov)
    verify_sse_managed_rooms(prov, ref)
    verify_sse_http_protocol(prov, received, ref)
    prov.close
    prov.close
  end

  private

  def wire_sse_handlers(prov)
    received = []
    prov.on_message { |room, cid, ev, data| received << format_received(room, cid, ev, data) }
    prov.on_join_request do |req|
      raise 'guard boom' if req[:room] == 'boom'

      req[:room] != 'denied-room' && req[:auth]['token'] == 'tok1'
    end
    received
  end

  def verify_sse_managed_rooms(prov, ref)
    r1 = prov.create_room('sse-room', maxClients: 1)
    prov.join_room(r1[:id], 'u1')
    full_err = capture_msg { prov.join_room(r1[:id], 'u1') }
    bc_err = capture_msg { prov.broadcast('nope', 'e', {}) }
    send_err = capture_msg { prov.send_to('nope', 'e', {}) }
    assert_equal [ref[:fullErr], ref[:broadcastMissingErr], ref[:sendMissingErr]], [full_err, bc_err, send_err]
  end

  def verify_sse_http_protocol(prov, received, ref)
    opt_res = dispatch_sse(prov, method: 'OPTIONS', url: '/sse')
    del_res = dispatch_sse(prov, method: 'DELETE', url: '/sse')
    assert_equal ref[:optStatus], opt_res.status
    assert_equal ref[:optAllowOrigin], opt_res.headers['Access-Control-Allow-Origin']
    assert_equal ref[:method405Status], del_res.status
    verify_sse_stream_and_posts(prov, received, ref)
  end

  def verify_sse_stream_and_posts(prov, received, ref)
    stream_res = dispatch_sse(prov, method: 'GET', url: '/sse?token=tok1&room=alpha,denied-room,boom')
    client_id = parse_sse_events(stream_res.body).first[:data][:clientId]
    assert_equal ref[:postStatuses], run_sse_posts(prov, client_id)
    prov.broadcast('alpha', 'server-push', { n: 7 })
    assert_equal ref[:streamEvents], summarize_sse_events(stream_res.body)
    assert_equal ref[:received], received
  end

  def run_sse_posts(prov, cid)
    { badJson: post_sse(prov, '/sse', '{bad'),
      missingCid: post_sse(prov, '/sse', JSON.generate({ event: 'hi' })),
      wrongToken: post_sse(prov, '/sse?token=wrong', JSON.generate({ clientId: cid, event: 'hi' })),
      unjoinedSend: post_room_send(prov, cid, 'other', 1),
      okSend: post_room_send(prov, cid, 'alpha', { hello: 'sse' }),
      unknownReserved: post_sse(prov, '/sse?token=tok1',
                                JSON.generate({ clientId: cid, event: 'molecule:unknown', data: {} })) }
  end

  def post_room_send(prov, cid, room, data)
    payload = { clientId: cid, event: 'molecule:room-send', data: { room:, event: 'chat', data: } }
    post_sse(prov, '/sse?token=tok1', JSON.generate(payload))
  end

  def dispatch_sse(prov, **req_opts)
    res = FakeHttpResponse.new
    prov.handle_request(FakeHttpRequest.new(**req_opts), res)
    res
  end

  def post_sse(prov, url, body)
    res = dispatch_sse(prov, method: 'POST', url:, body:)
    [res.status, res.json_body]
  end

  def parse_sse_events(text)
    text.split("\n\n").filter_map { |frame| parse_sse_frame(frame) }
  end

  def parse_sse_frame(frame)
    lines = frame.split("\n")
    ev = extract_sse_field(lines, 'event: ')
    dat = extract_sse_field(lines, 'data: ')
    { event: ev, data: JSON.parse(dat, symbolize_names: true) } if ev && dat
  end

  def extract_sse_field(lines, prefix)
    line = lines.find { |l| l.start_with?(prefix) }
    line&.delete_prefix(prefix)
  end

  def summarize_sse_events(text)
    parse_sse_events(text).map do |e|
      { event: e[:event], room: e[:data][:room], reason: e[:data][:reason],
        n: e[:data][:n], presenceCount: e[:data][:presence]&.length }
    end
  end
end

# Parity checks for @molecule/api-realtime-ws.
module WsParityChecks
  Ws = Molecule::Providers::Realtime::Ws

  def verify_ws(ref)
    prov = Ws.create_provider(deferAttach: true)
    prov.attach_http_server(Object.new)
    received, guard_calls = wire_ws_handlers(prov)
    verify_ws_managed_rooms(prov, ref)
    verify_ws_protocol(prov, received, guard_calls, ref)
    prov.close
    prov.close
  end

  private

  def wire_ws_handlers(prov)
    received = []
    guard_calls = []
    prov.on_message { |room, cid, ev, data| received << format_received(room, cid, ev, data) }
    prov.on_join_request do |req|
      guard_calls << { room: req[:room], auth: norm(req[:auth]) }
      req[:room] != 'private'
    end
    [received, guard_calls]
  end

  def verify_ws_managed_rooms(prov, ref)
    r1 = prov.create_room('ws-room', maxClients: 1)
    prov.join_room(r1[:id], 'w1')
    full_err = capture_msg { prov.join_room(r1[:id], 'w1') }
    bc_err = capture_msg { prov.broadcast('nope', 'e', {}) }
    send_err = capture_msg { prov.send_to('nope', 'e', {}) }
    assert_equal [ref[:fullErr], ref[:broadcastMissingErr], ref[:sendMissingErr]], [full_err, bc_err, send_err]
  end

  def verify_ws_protocol(prov, received, guard_calls, ref)
    sock = FakeWsSocket.new
    prov.wss.emit_connection(sock, FakeHttpRequest.new(method: 'GET', url: '/?token=ws-tok'))
    send_ws_test_frames(sock)
    assert_equal ref[:guardCalls], guard_calls
    assert_equal ref[:received], received
    assert_equal ref[:frames].sort_by(&:to_s), summarize_ws_frames(sock.frames).sort_by(&:to_s)
  end

  def send_ws_test_frames(sock)
    sock.receive(event: 'molecule:join', data: { room: 'chat' })
    sock.receive(event: 'molecule:join', data: { room: 'private' })
    sock.receive(event: 'molecule:join', data: {})
    sock.receive(event: 'molecule:room-send', data: { room: 'chat', event: 'msg', data: { text: 'hello-ws' } })
    sock.receive(event: 'molecule:leave', data: { room: 'chat' })
  end

  def summarize_ws_frames(frames)
    frames.map do |f|
      { event: f[:event], room: f.dig(:data, :room), reason: f.dig(:data, :reason),
        presenceCount: f.dig(:data, :presence)&.length }
    end
  end
end

# Parity checks for @molecule/api-realtime-yjs.
module YjsParityChecks
  Yjs = Molecule::Providers::Realtime::Yjs

  def verify_yjs(ref)
    assert_equal ref[:constants],
                 { YJS_UPDATE_EVENT: Yjs::YJS_UPDATE_EVENT, YJS_AWARENESS_EVENT: Yjs::YJS_AWARENESS_EVENT }
    hashes = ref[:hashes].map { |id, _| [id, Yjs.client_id_to_awareness_id(id)] }
    assert_equal ref[:hashes], hashes
    run_yjs_parity_flow(ref)
  end

  private

  def run_yjs_parity_flow(ref)
    prov = Yjs.create_provider
    logs = wire_yjs_handlers(prov)
    room = prov.create_room('board', persistent: true, maxClients: 2)
    prov.join_room(room[:id], 'alice')
    assert_equal ref[:initMsgs], encode_yjs_msgs(prov.pending)
    verify_yjs_sync_and_awareness(prov, room[:id], ref)
    prov.close
    assert_yjs_logs(logs, ref)
  end

  def assert_yjs_logs(logs, ref)
    assert_equal [ref[:conns], ref[:disconns], ref[:events]],
                 [logs[:conns], logs[:disconns], norm(logs[:events])]
  end

  def wire_yjs_handlers(prov)
    logs = { conns: [], disconns: [], events: [] }
    prov.on_connection { |cid| logs[:conns] << cid }
    prov.on_disconnection { |cid, reason| logs[:disconns] << [cid, reason] }
    prov.on_message { |room, cid, ev, data| logs[:events] << { roomId: room, clientId: cid, event: ev, data: } }
    logs
  end

  def verify_yjs_sync_and_awareness(prov, room_id, ref)
    src = prov.create_room('src', persistent: true)
    prov.join_room(src[:id], 'extractor')
    prov.pending
    prov.join_room(room_id, 'bob')
    prov.pending
    full_err = capture_msg { prov.join_room(room_id, 'charlie') }
    assert_equal ref[:fullErr], full_err
    verify_yjs_relays(prov, room_id, ref)
  end

  def verify_yjs_relays(prov, room_id, ref)
    doc_bytes = ref[:docUpdateBytes].pack('C*')
    aw_bytes = ref[:awUpdateBytes].pack('C*')
    prov.apply_inbound(roomId: room_id, clientId: 'alice', event: Yjs::YJS_UPDATE_EVENT, data: doc_bytes)
    assert_equal ref[:relayDoc], encode_yjs_msgs(prov.pending)
    prov.apply_inbound(roomId: room_id, clientId: 'alice', event: Yjs::YJS_AWARENESS_EVENT, data: aw_bytes)
    assert_equal ref[:relayAw], encode_yjs_msgs(prov.pending)
    verify_yjs_presence_and_leave(prov, room_id, ref)
  end

  def verify_yjs_presence_and_leave(prov, room_id, ref)
    prov.apply_inbound(roomId: room_id, clientId: 'alice', event: 'chat', data: { text: 'yo' })
    presence = prov.get_presence(room_id).map { |p| { clientId: p[:clientId], metadata: norm(p[:metadata]) } }
    assert_equal ref[:presenceBeforeLeave], presence
    bad_err = capture_msg { prov.broadcast(room_id, Yjs::YJS_UPDATE_EVENT, 'not-bytes') }
    assert_equal ref[:badUpdateErr], bad_err
    verify_yjs_leave_and_late_join(prov, room_id, ref)
  end

  def verify_yjs_leave_and_late_join(prov, room_id, ref)
    prov.leave_room(room_id, 'alice')
    assert_equal ref[:leaveMsgs], encode_yjs_msgs(prov.pending)
    prov.join_room(room_id, 'dave')
    assert_equal ref[:daveSnap], encode_yjs_msgs(prov.pending)
  end

  def encode_yjs_msgs(msgs)
    msgs.map { |m| { roomId: m[:roomId], clientId: m[:clientId], event: m[:event], bytes: m[:data].bytes } }
  end
end

# Published-npm parity tests for all four realtime providers.
class RealtimeProvidersTest < Minitest::Test
  include SocketioParityChecks
  include SseParityChecks
  include WsParityChecks
  include YjsParityChecks

  raw, err, status = Open3.capture3('node', File.join(__dir__, 'reference/realtime_providers.mjs'))
  raise "Published realtime_providers reference failed: #{err}" unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    silent = Object.new
    Molecule::Logger::LEVELS.take(5).each { |lvl| silent.define_singleton_method(lvl) { |*| nil } }
    Molecule::Logger.logger = silent
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_realtime_socketio = verify_socketio(REF.fetch(:socketio))
  def test_realtime_sse = verify_sse(REF.fetch(:sse))
  def test_realtime_ws = verify_ws(REF.fetch(:ws))
  def test_realtime_yjs = verify_yjs(REF.fetch(:yjs))

  private

  def norm(val) = JSON.parse(JSON.generate(val), symbolize_names: true)
  def presence_ids(prov, room_id) = prov.get_presence(room_id).map { |p| p[:clientId] }

  def format_received(room, cid, event_name, data)
    { roomId: room, hasClient: !cid.empty?, event: event_name, data: norm(data) }
  end

  def capture_msg
    yield
    nil
  rescue StandardError => e
    e.message
  end
end
