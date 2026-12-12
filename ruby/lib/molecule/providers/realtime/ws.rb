# frozen_string_literal: true

require 'json'
require 'securerandom'
require 'uri'
require_relative '../../bond'
require_relative 'protocol_base'

module Molecule
  module Providers
    module Realtime
      # Raw WebSocket (`ws`) realtime provider (@molecule/api-realtime-ws).
      module Ws
        DEFAULT_MAX_FRAME_BYTES = 1_048_576

        # Lightweight in-process WebSocketServer double used when no custom ws_factory is given.
        class LocalWsServer
          attr_reader :options, :attached_server, :port

          def initialize(options = {})
            @options = options
            @attached_server = options[:server]
            @port = options[:port]
            @handlers = {}
            @closed = false
          end

          def on(event, &block) = (@handlers[event.to_s] ||= []) << block
          def emit_connection(socket, request) = (@handlers['connection'] || []).each { |h| h.call(socket, request) }
          def closed? = @closed

          def close
            @closed = true
            yield(nil) if block_given?
          end
        end

        # Frame parsing, protocol event routing, and room dispatch for Ws::Provider.
        module FrameProtocol
          private

          def handle_raw_message(client, raw)
            parsed = parse_frame(raw)
            return unless parsed && valid_frame_header?(parsed)

            event = parsed.key?('event') ? parsed['event'] : 'message'
            return handle_protocol_event(client, event, parsed['data']) if event.start_with?('molecule:')

            dispatch_app_message(client, event, parsed['data'], parsed['room'])
          end

          def valid_frame_header?(parsed)
            event = parsed.key?('event') ? parsed['event'] : 'message'
            event.is_a?(String) && !event.empty? && (parsed['room'].nil? || parsed['room'].is_a?(String))
          end

          def parse_frame(raw)
            parsed = JSON.parse(raw.to_s)
            parsed.is_a?(Hash) ? parsed : nil
          rescue JSON::ParserError
            nil
          end

          def handle_protocol_event(client, event, data)
            dispatch_protocol_frame(client, event, data)
          rescue StandardError => e
            Bond.logger.error('Realtime ws protocol event handling failed', { error: e })
            return unless event == 'molecule:join'

            send_frame(client[:socket], 'molecule:join-denied',
                       { room: ProtocolBase.extract_room(data) || '', reason: 'internal error' })
          end

          def dispatch_protocol_frame(client, event, data)
            case event
            when 'molecule:join' then handle_join_frame(client, data)
            when 'molecule:leave' then handle_leave_frame(client, data)
            when 'molecule:room-send' then handle_room_send_frame(client, data)
            else Bond.logger.debug("Realtime unknown reserved event \"#{event}\" ignored",
                                   { clientId: client[:client_id] })
            end
          end

          def handle_join_frame(client, data)
            room = ProtocolBase.extract_room(data)
            unless room
              return send_frame(client[:socket], 'molecule:join-denied', { room: '', reason: 'invalid payload' })
            end

            verdict = ProtocolBase.evaluate_join_guards(@join_guards, build_join_req(client, room))
            unless verdict[:allowed]
              return send_frame(client[:socket], 'molecule:join-denied', { room:, reason: verdict[:reason] })
            end

            complete_ws_join(client, room)
          end

          def complete_ws_join(client, room)
            added = @rooms.join_protocol(room, client[:client_id])
            client[:protocol_rooms].add(room) if added
            send_frame(client[:socket], 'molecule:joined', { room: })
            send_protocol_presence(room) if added
          end

          def build_join_req(client, room)
            { clientId: client[:client_id], room:, auth: client[:auth], headers: client[:headers] }
          end

          def handle_leave_frame(client, data)
            room = ProtocolBase.extract_room(data)
            unless room
              Bond.logger.debug('Realtime molecule:leave with malformed payload ignored',
                                { clientId: client[:client_id] })
              return
            end

            changed = untrack_protocol_member(client, room)
            send_frame(client[:socket], 'molecule:left', { room: })
            send_protocol_presence(room) if changed
          end

          def handle_room_send_frame(client, data)
            return unless ProtocolBase.valid_room_send?(data)

            room, inner_event, inner_data = ProtocolBase.unpack_room_send(data)
            unless client[:protocol_rooms].include?(room)
              Bond.logger.debug(
                "Realtime molecule:room-send to un-joined room \"#{room}\" ignored (client \"#{client[:client_id]}\")"
              )
              return
            end

            @message_handlers.each { |h| h.call(room, client[:client_id], inner_event, inner_data) }
          end

          def dispatch_app_message(client, event, data, target_room)
            dispatch_managed_ws(client[:client_id], event, data, target_room)
            dispatch_protocol_ws(client, event, data, target_room)
          end

          def dispatch_managed_ws(client_id, event, data, target_room)
            @rooms.managed.each do |room_id, state|
              next if target_room && target_room != room_id
              next unless state[:room][:clients].include?(client_id)

              @message_handlers.each { |h| h.call(room_id, client_id, event, data) }
            end
          end

          def dispatch_protocol_ws(client, event, data, target_room)
            client[:protocol_rooms].each do |room|
              next if target_room && target_room != room

              @message_handlers.each { |h| h.call(room, client[:client_id], event, data) }
            end
          end
        end

        # Server binding, connection registration, and disconnect cleanup for Ws::Provider.
        module ConnectionLifecycle
          private

          def configure_bind(cfg)
            http_server = cfg[:httpServer] || cfg[:http_server]
            return init_wss(http_server) if http_server
            return if defer_bind?(cfg)

            cfg[:port].nil? ? log_deferred_notice : init_wss
          end

          def defer_bind?(cfg) = (cfg[:deferAttach] || cfg[:defer_attach]) == true

          def log_deferred_notice
            Bond.logger.info(
              'Realtime ws provider created with no port or httpServer — deferring until ' \
              "attachHttpServer(server) is called. Pass { port } (e.g. { port: #{@port} }) to bind " \
              'a standalone server immediately instead.'
            )
          end

          def init_wss(server = nil)
            return if @wss

            opts = { maxPayload: DEFAULT_MAX_FRAME_BYTES }.merge(@server_options)
            opts = server ? opts.merge(server:) : opts.merge(port: @port)
            @wss = @ws_factory ? @ws_factory.call(opts) : LocalWsServer.new(opts)
            @wss.on('connection') { |socket, request| wire_connection(socket, request) }
          end

          def wire_connection(socket, request)
            client = register_client(socket, request)
            @connection_handlers.each { |h| h.call(client[:client_id], { remoteAddress: request.remote_address }) }
            socket.on('message') { |raw| handle_raw_message(client, raw) }
            socket.on('close') { |code| handle_socket_close(client, code) }
          end

          def register_client(socket, request)
            client_id = SecureRandom.uuid
            client = { socket:, client_id:, auth: parse_upgrade_auth(request.url),
                       headers: (request.headers || {}).transform_keys(&:downcase), protocol_rooms: Set.new }
            @clients[client_id] = client
            client
          end

          def parse_upgrade_auth(raw_url)
            url = URI.parse("ws://localhost#{raw_url || '/'}")
            URI.decode_www_form(url.query.to_s).to_h
          rescue URI::InvalidURIError
            {}
          end

          def handle_socket_close(client, code)
            @rooms.remove_from_all_managed(client[:client_id], prune_empty: false)
            client[:protocol_rooms].to_a.each do |room|
              untrack_protocol_member(client, room)
              send_protocol_presence(room)
            end
            @clients.delete(client[:client_id])
            @disconnection_handlers.each { |h| h.call(client[:client_id], "close:#{code}") }
          end

          def send_frame(socket, event, data)
            socket.send(JSON.generate({ event:, data: })) if socket.open?
          end

          def send_protocol_presence(room)
            members = @rooms.protocol[room]
            return unless members

            payload = @rooms.protocol_presence_payload(room)
            members.each_key do |cid|
              client = @clients[cid]
              send_frame(client[:socket], 'molecule:presence', payload) if client
            end
          end

          def untrack_protocol_member(client, room)
            removed = @rooms.leave_protocol(room, client[:client_id])
            client[:protocol_rooms].delete(room)
            removed
          end

          def resolve_broadcast_targets(room_id)
            return @rooms.managed[room_id][:room][:clients] if @rooms.managed.key?(room_id)
            return @rooms.protocol[room_id].keys if @rooms.protocol.key?(room_id)

            raise "Room \"#{room_id}\" does not exist"
          end
        end

        # Raw WebSocket RealtimeProvider with JSON framing and client-initiated room-join protocol.
        class Provider
          include FrameProtocol
          include ConnectionLifecycle

          attr_reader :wss, :port

          def initialize(config = {})
            cfg = config.transform_keys(&:to_sym)
            @server_options = cfg[:serverOptions] || cfg[:server_options] || {}
            @ws_factory = cfg[:ws_factory]
            @port = ProtocolBase.resolve_port(cfg[:port], 'WS_PORT')
            init_state
            configure_bind(cfg)
          end

          def create_room(name, options = {}) = @rooms.create_room(name, options)
          def join_room(room_id, client_id) = @rooms.join_managed(room_id, client_id) && nil
          def leave_room(room_id, client_id) = @rooms.leave_managed(room_id, client_id) && nil
          def on_message(handler = nil, &block) = @message_handlers << (handler || block)
          def on_connection(handler = nil, &block) = @connection_handlers << (handler || block)
          def on_disconnection(handler = nil, &block) = @disconnection_handlers << (handler || block)
          def on_join_request(guard = nil, &block) = @join_guards << (guard || block)
          def get_presence(room_id) = @rooms.presence_for(room_id)
          def rooms = @rooms.all_rooms
          alias get_rooms rooms
          def attach_http_server(server) = init_wss(server)

          def broadcast(room_id, event, data)
            targets = resolve_broadcast_targets(room_id)
            payload = JSON.generate({ event:, data: })
            targets.each do |cid|
              client = @clients[cid]
              client[:socket].send(payload) if client && client[:socket].open?
            end
            nil
          end

          def send_to(client_id, event, data)
            client = @clients[client_id]
            raise "Client \"#{client_id}\" is not connected" unless client

            client[:socket].send(JSON.generate({ event:, data: }))
            nil
          end

          def close
            return nil if @closed

            @closed = true
            @clients.each_value { |c| c[:socket].terminate }
            clear_state
            @wss&.close
            nil
          end

          private

          def init_state
            @rooms = RoomRegistry.new
            @clients = {}
            @message_handlers = []
            @connection_handlers = []
            @disconnection_handlers = []
            @join_guards = []
            @wss = nil
            @closed = false
          end

          def clear_state
            @rooms.clear
            @clients.clear
            [@message_handlers, @connection_handlers, @disconnection_handlers, @join_guards].each(&:clear)
          end
        end

        def self.create_provider(config = {}) = Provider.new(config)
      end
    end
  end
end
