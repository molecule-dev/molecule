# frozen_string_literal: true

require_relative '../../bond'
require_relative 'protocol_base'

module Molecule
  module Providers
    module Realtime
      # Socket.io realtime provider (@molecule/api-realtime-socketio).
      module Socketio
        # Minimal in-process Socket.io-compatible namespace/server double used when no custom server is passed.
        class LocalNamespace
          attr_reader :sockets

          def initialize
            @sockets = {}
            @rooms = {}
            @connection_handlers = []
          end

          def on(event, &block)
            @connection_handlers << block if event.to_s == 'connection'
          end

          def register_socket(socket)
            @sockets[socket.id] = socket
            @connection_handlers.each { |h| h.call(socket) }
          end

          def add_to_room(room, socket_id) = (@rooms[room] ||= Set.new).add(socket_id)
          def remove_from_room(room, socket_id) = @rooms[room]&.delete(socket_id)

          def to(room)
            ids = @rooms[room] ? @rooms[room].to_a : []
            RoomEmitter.new(@sockets, ids)
          end

          # Emits an event to every socket currently in a room.
          RoomEmitter = Data.define(:sockets, :ids) do
            def emit(event, data)
              ids.each { |id| sockets[id]&.emit(event, data) }
            end
          end
        end

        # Minimal in-process Socket.io-compatible server container.
        class LocalServer
          attr_reader :attached_server, :port, :options

          def initialize(server_or_port, options = {})
            @attached_server = server_or_port unless server_or_port.is_a?(Integer)
            @port = server_or_port if server_or_port.is_a?(Integer)
            @options = options
            @namespaces = {}
            @closed = false
          end

          def of(name = '/') = (@namespaces[name] ||= LocalNamespace.new)
          def closed? = @closed

          def close
            @closed = true
            yield if block_given?
          end
        end

        # Socket event wiring and protocol room-join handling for Socketio::Provider.
        module SocketWiring
          private

          def wire_socket(socket)
            notify_connected(socket)
            wire_protocol_events(socket)
            wire_app_events(socket)
            wire_disconnect(socket)
          end

          def notify_connected(socket)
            addr = socket.handshake[:address] || socket.handshake['address']
            @connection_handlers.each { |h| h.call(socket.id, { remoteAddress: addr }) }
          end

          def wire_protocol_events(socket)
            socket.on('molecule:join') { |payload| safe_protocol_join(socket, payload) }
            socket.on('molecule:leave') { |payload| handle_protocol_leave(socket, payload) }
            socket.on('molecule:room-send') { |payload| handle_room_send(socket, payload) }
          end

          def safe_protocol_join(socket, payload)
            handle_protocol_join(socket, payload)
          rescue StandardError => e
            Bond.logger.error('Realtime molecule:join handling failed — denying join', { error: e })
            room = ProtocolBase.extract_room(payload) || ''
            socket.emit('molecule:join-denied', { room:, reason: 'internal error' })
          end

          def handle_protocol_join(socket, payload)
            room = ProtocolBase.extract_room(payload)
            return socket.emit('molecule:join-denied', { room: '', reason: 'invalid payload' }) unless room

            verdict = evaluate_socket_join(socket, room)
            return socket.emit('molecule:join-denied', { room:, reason: verdict[:reason] }) unless verdict[:allowed]

            complete_protocol_join(socket, room)
          end

          def evaluate_socket_join(socket, room)
            hs = socket.handshake
            req = { clientId: socket.id, room:, auth: hs[:auth] || hs['auth'] || {},
                    headers: hs[:headers] || hs['headers'] }
            ProtocolBase.evaluate_join_guards(@join_guards, req)
          end

          def complete_protocol_join(socket, room)
            socket.join(room)
            added = @rooms.join_protocol(room, socket.id)
            (@socket_protocol_rooms[socket.id] ||= Set.new).add(room) if added
            socket.emit('molecule:joined', { room: })
            emit_protocol_presence(room) if added
          end

          def handle_protocol_leave(socket, payload)
            room = ProtocolBase.extract_room(payload)
            unless room
              Bond.logger.debug('Realtime molecule:leave with malformed payload ignored', { clientId: socket.id })
              return
            end

            socket.leave(room)
            changed = untrack_protocol_member(socket.id, room)
            socket.emit('molecule:left', { room: })
            emit_protocol_presence(room) if changed
          end

          def handle_room_send(socket, payload)
            return unless ProtocolBase.valid_room_send?(payload)

            room, event, data = ProtocolBase.unpack_room_send(payload)
            unless @socket_protocol_rooms[socket.id]&.include?(room)
              Bond.logger.debug(
                "Realtime molecule:room-send to un-joined room \"#{room}\" ignored (client \"#{socket.id}\")"
              )
              return
            end

            @message_handlers.each { |h| h.call(room, socket.id, event, data) }
          end

          def wire_app_events(socket)
            socket.on_any do |event, data|
              next if event.to_s.start_with?('molecule:')

              dispatch_to_joined_rooms(socket.id, event, data)
            end
          end

          def dispatch_to_joined_rooms(socket_id, event, data)
            @rooms.managed.each do |room_id, state|
              next unless state[:room][:clients].include?(socket_id)

              @message_handlers.each { |h| h.call(room_id, socket_id, event, data) }
            end
            @socket_protocol_rooms[socket_id]&.each do |room|
              @message_handlers.each { |h| h.call(room, socket_id, event, data) }
            end
          end

          def wire_disconnect(socket)
            socket.on('disconnect') do |reason|
              @rooms.remove_from_all_managed(socket.id, prune_empty: false)
              disconnect_protocol_rooms(socket.id)
              @disconnection_handlers.each { |h| h.call(socket.id, reason) }
            end
          end
        end

        # Presence and protocol-room bookkeeping helpers for Socketio::Provider.
        module PresenceTracking
          private

          def disconnect_protocol_rooms(socket_id)
            joined = @socket_protocol_rooms[socket_id]
            return unless joined

            joined.to_a.each do |room|
              untrack_protocol_member(socket_id, room)
              emit_protocol_presence(room)
            end
          end

          def untrack_protocol_member(socket_id, room)
            removed = @rooms.leave_protocol(room, socket_id)
            joined = @socket_protocol_rooms[socket_id]
            return removed unless joined

            joined.delete(room)
            @socket_protocol_rooms.delete(socket_id) if joined.empty?
            removed
          end

          def emit_protocol_presence(room)
            @nsp&.to(room)&.emit('molecule:presence', @rooms.protocol_presence_payload(room))
          end
        end

        # Socket.io RealtimeProvider implementation with client-initiated room-join protocol.
        class Provider
          include SocketWiring
          include PresenceTracking

          attr_reader :io, :namespace_instance, :port

          def initialize(config = {})
            cfg = config.transform_keys(&:to_sym)
            configure_options(cfg)
            init_state
            init_io(cfg[:httpServer] || cfg[:http_server]) unless defer_attach?(cfg)
          end

          def create_room(name, options = {}) = @rooms.create_room(name, options)

          def join_room(room_id, client_id)
            @rooms.join_managed(room_id, client_id, check_member_first: true)
            socket = @nsp&.sockets&.dig(client_id)
            socket&.join(room_id)
            nil
          end

          def leave_room(room_id, client_id)
            return nil unless @rooms.leave_managed(room_id, client_id)

            socket = @nsp&.sockets&.dig(client_id)
            socket&.leave(room_id)
            nil
          end

          def broadcast(room_id, event, data)
            @nsp&.to(room_id)&.emit(event, data)
            nil
          end

          def send_to(client_id, event, data)
            socket = @nsp&.sockets&.dig(client_id)
            raise "Client \"#{client_id}\" is not connected" unless socket

            socket.emit(event, data)
            nil
          end

          def on_message(handler = nil, &block) = @message_handlers << (handler || block)
          def on_connection(handler = nil, &block) = @connection_handlers << (handler || block)
          def on_disconnection(handler = nil, &block) = @disconnection_handlers << (handler || block)
          def on_join_request(guard = nil, &block) = @join_guards << (guard || block)
          def get_presence(room_id) = @rooms.presence_for(room_id)
          def rooms = @rooms.all_rooms
          alias get_rooms rooms
          def attach_http_server(server) = init_io(server)

          def close
            clear_state
            @io&.close
            nil
          end

          private

          def configure_options(cfg)
            @server_options = cfg[:serverOptions] || cfg[:server_options] || {}
            @namespace_path = cfg[:namespace] || '/'
            @server_factory = cfg[:server_factory]
            @port = ProtocolBase.resolve_port(cfg[:port], 'SOCKETIO_PORT')
          end

          def defer_attach?(cfg) = cfg[:deferAttach] || cfg[:defer_attach]

          def init_state
            @rooms = RoomRegistry.new
            @socket_protocol_rooms = {}
            @message_handlers = []
            @connection_handlers = []
            @disconnection_handlers = []
            @join_guards = []
            @io = nil
            @nsp = nil
          end

          def clear_state
            @rooms.clear
            @socket_protocol_rooms.clear
            [@message_handlers, @connection_handlers, @disconnection_handlers, @join_guards].each(&:clear)
          end

          def init_io(server = nil)
            return if @io

            @io = build_io(server)
            @nsp = @io.of(@namespace_path)
            @namespace_instance = @nsp
            @nsp.on('connection') { |socket| wire_socket(socket) }
          end

          def build_io(server)
            return @server_factory.call(server || @port, @server_options) if @server_factory

            LocalServer.new(server || @port, @server_options)
          end
        end

        def self.create_provider(config = {}) = Provider.new(config)
      end
    end
  end
end
