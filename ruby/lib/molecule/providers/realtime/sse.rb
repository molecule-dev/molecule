# frozen_string_literal: true

require_relative 'sse_http'

module Molecule
  module Providers
    module Realtime
      # Server-Sent Events (SSE) realtime provider (@molecule/api-realtime-sse).
      module Sse
        # HTTP server attachment and detachment helpers for Sse::Provider.
        module ServerAttachment
          private

          def configure_attach(cfg)
            http_server = cfg[:httpServer] || cfg[:http_server]
            return attach(http_server) if http_server
            return if defer_attach?(cfg)

            cfg[:port].nil? ? log_deferred_notice : attach
          end

          def defer_attach?(cfg) = (cfg[:deferAttach] || cfg[:defer_attach]) == true

          def log_deferred_notice
            Bond.logger.info(
              'Realtime SSE provider created with no port or httpServer — deferring until ' \
              "attachHttpServer(server) is called. Pass { port } (e.g. { port: #{@port} }) to bind " \
              'a standalone server immediately instead.'
            )
          end

          def resolve_default_cors_origin
            return '*' unless ENV.fetch('NODE_ENV', nil) == 'production'

            origin = ENV.fetch('APP_ORIGIN', nil) || ENV.fetch('SITE_ORIGIN', nil)
            return origin if origin && !origin.empty?

            Bond.logger.warn(
              'Realtime SSE corsOrigin defaulted to "*" in production because neither corsOrigin, ' \
              'APP_ORIGIN, nor SITE_ORIGIN is set — the realtime stream and message endpoints are ' \
              'reachable cross-origin. Set corsOrigin explicitly, or APP_ORIGIN/SITE_ORIGIN, to close this.'
            )
            '*'
          end

          def attach(server = nil)
            return if @attached_server

            if server
              attach_shared_server(server)
            elsif @server_factory
              @own_server = @server_factory.call(method(:handle_request), @port)
              @attached_server = @own_server
            end
          end

          def attach_shared_server(server)
            @attached_server = server
            existing = server.respond_to?(:listeners) ? server.listeners('request') : []
            return server.on('request', &method(:handle_request)) if existing.empty?

            wrap_shared_server(server, existing)
          end

          def wrap_shared_server(server, existing)
            @displaced_listeners = existing.dup
            server.remove_all_listeners('request')
            @shared_dispatcher = lambda do |req, res|
              pathname = parse_request_url(req).path
              pathname == @path ? handle_request(req, res) : @displaced_listeners.each { |l| l.call(req, res) }
            end
            server.on('request', &@shared_dispatcher)
          end

          def detach_servers
            detach_shared_server if @attached_server && !@attached_server.equal?(@own_server)
            @own_server&.close
          end

          def detach_shared_server
            if @shared_dispatcher
              @attached_server.remove_listener('request', @shared_dispatcher)
              @displaced_listeners.each { |l| @attached_server.on('request', &l) }
              @shared_dispatcher = nil
              @displaced_listeners = []
            elsif @attached_server.respond_to?(:off)
              @attached_server.off('request', method(:handle_request))
            end
          end
        end

        # SSE RealtimeProvider implementation with CORS, handshake binding, and shared server attach.
        class Provider
          include GetHandler
          include PostHandler
          include StreamLifecycle
          include ServerAttachment

          attr_reader :path, :cors_origin, :port, :attached_server

          def initialize(config = {})
            cfg = config.transform_keys(&:to_sym)
            configure_options(cfg)
            init_collections
            init_server_refs
            configure_attach(cfg)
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
          def attach_http_server(server) = attach(server)

          def broadcast(room_id, event, data)
            resolve_broadcast_targets(room_id).each do |cid|
              client = @clients[cid]
              write_sse(client[:response], event, data) if client && !client[:response].writable_ended?
            end
            nil
          end

          def send_to(client_id, event, data)
            client = @clients[client_id]
            raise "Client \"#{client_id}\" is not connected" unless client

            write_sse(client[:response], event, data)
            nil
          end

          def close
            return nil if @closed

            @closed = true
            end_all_clients
            clear_state
            detach_servers
            nil
          end

          private

          def configure_options(cfg)
            @path = cfg.fetch(:path, '/sse')
            @keep_alive_interval = cfg[:keepAliveInterval] || cfg[:keep_alive_interval] || 30_000
            @custom_headers = (cfg[:headers] || {}).transform_keys(&:to_s)
            @port = ProtocolBase.resolve_port(cfg[:port], 'SSE_PORT')
            @cors_origin = resolve_cors_origin(cfg)
            @server_factory = cfg[:server_factory]
          end

          def resolve_cors_origin(cfg)
            cfg[:corsOrigin] || cfg[:cors_origin] || resolve_default_cors_origin
          end

          def init_collections
            @rooms = RoomRegistry.new
            @clients = {}
            @message_handlers = []
            @connection_handlers = []
            @disconnection_handlers = []
            @join_guards = []
          end

          def init_server_refs
            @own_server = nil
            @attached_server = nil
            @shared_dispatcher = nil
            @displaced_listeners = []
            @closed = false
          end

          def resolve_broadcast_targets(room_id)
            return @rooms.managed[room_id][:room][:clients] if @rooms.managed.key?(room_id)
            return @rooms.protocol[room_id].keys if @rooms.protocol.key?(room_id)

            raise "Room \"#{room_id}\" does not exist"
          end

          def end_all_clients
            @clients.each_value { |c| c[:response].end unless c[:response].writable_ended? }
            @clients.clear
          end

          def clear_state
            @rooms.clear
            [@message_handlers, @connection_handlers, @disconnection_handlers, @join_guards].each(&:clear)
          end
        end

        def self.create_provider(config = {}) = Provider.new(config)
      end
    end
  end
end
